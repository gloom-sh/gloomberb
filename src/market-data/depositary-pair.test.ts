import { beforeEach, expect, test } from "bun:test";
import type { Quote } from "../types/financials";
import { cedearRatioText, compareDepositaryPair, controlledSpotRate, controlledSpotRateNote, depositaryPairText, fxSymbolSpotRate, issuerDepositaryPair, listingCedearRatio, listingDepositaryPair, pairPriceInput, pesoImpliedRates, premiumText, type PairPriceInput } from "./depositary-pair";
import { baseCurrencyFiguresNote } from "../utils/fundamentals";
import { ahPairOf, ahPairSide, ahSpotFromUsdValues, compareAhPair, compareDSharePair } from "./ah-pair";
import { setReaderClockZone } from "../utils/utc-time";

// The expected times are UTC's: every test reads them there, whatever the host's zone.
beforeEach(() => setReaderClockZone("UTC"));

const FRI_CLOSE = Date.UTC(2026, 9, 23, 20, 0);

test("an OTC receipt pairs with its Japanese primary, not the OTC ordinary or a different share class", () => {
  const issuer = { issuer: "example", country: "JP", name: "Example", listings: [
    { name: "Example", symbol: "9999", exchange: "JPX", primary: true, isin: "JP0000000001" },
    { name: "Example", symbol: "EXAMF", exchange: "OTC", primary: false },
    { name: "Example", symbol: "EXMBY", exchange: "OTC", primary: false, depositary: true, sharesPerReceipt: 5, underlyingIsin: "JP0000000002" },
    { name: "Example", symbol: "EXAMY", exchange: "OTC", primary: false, depositary: true, sharesPerReceipt: 20, underlyingIsin: "JP0000000001" },
  ] };
  const pair = { receipt: "EXAMY:OTC", ordinary: ["9999:JPX"], ratio: 20 };
  expect(issuerDepositaryPair({ ...issuer, requestedSymbol: "9999:JPX" })).toEqual({ pair, receiptSide: false });
  expect(issuerDepositaryPair({ ...issuer, requestedSymbol: "EXAMY:OTC" })).toEqual({ pair, receiptSide: true });
  expect(issuerDepositaryPair({ ...issuer, requestedSymbol: "EXAMF:OTC" })).toBeNull();
});

function quote(fields: Partial<Quote>): Quote {
  return { symbol: "X", price: 1, currency: "USD", change: 0, changePercent: 0, lastUpdated: FRI_CLOSE, ...fields } as Quote;
}

function input(symbol: string, price: number, currency: string, observedAt: number | null, open = false): PairPriceInput {
  return { symbol, price, currency, observedAt, open };
}

test("the implied rate is home × ratio / ADR, and the premium is the receipt over the shares it holds at spot", () => {
  // GGAL at $37.91 holds ten GGAL.BA at ARS 6,260: 1,651 pesos a dollar, against an official 1,529.
  const ggal = compareDepositaryPair(10, input("GGAL", 37.91, "USD", FRI_CLOSE), input("GGAL.BA", 6260, "ARS", FRI_CLOSE - 60_000),
    { rate: 1529, observedAt: FRI_CLOSE }, FRI_CLOSE)!;
  expect(ggal.impliedFx).toBeCloseTo(1651.28, 2);
  expect(ggal.premiumPercent).toBeCloseTo(-7.4, 1);
  expect(premiumText(ggal.premiumPercent!)).toBe("-7.4% discount");
  expect(ggal.timingNote).toBeNull();
  // TSM at $418.51 holds five 2330.TW at NT$2,385: 28.49 against 32.57, a 14.3% premium.
  const tsm = compareDepositaryPair(5, input("TSM", 418.51, "USD", FRI_CLOSE), input("2330.TW", 2385, "TWD", Date.UTC(2026, 9, 22, 5, 30)),
    { rate: 32.57, observedAt: FRI_CLOSE }, FRI_CLOSE)!;
  expect(tsm.impliedFx).toBeCloseTo(28.494, 3);
  expect(premiumText(tsm.premiumPercent!)).toBe("+14.3% premium");
  expect(tsm.timingNote).toBe("Both markets are closed: 2330.TW from Thu 22 Oct 05:30 UTC, TSM from Fri 23 Oct 20:00 UTC, 1 day 14 h apart.");
  // No spot leaves the rate and drops the premium; a receipt not in dollars is no comparison.
  expect(compareDepositaryPair(5, input("TSM", 418.51, "USD", FRI_CLOSE), input("2330.TW", 2385, "TWD", FRI_CLOSE), null)?.premiumPercent).toBeNull();
  expect(compareDepositaryPair(5, input("TSM", 418.51, "EUR", FRI_CLOSE), input("2330.TW", 2385, "TWD", FRI_CLOSE), null)).toBeNull();
});

test("a closed home market beside a trading receipt says the prices are apart", () => {
  const now = Date.UTC(2026, 9, 26, 15, 0);
  const note = compareDepositaryPair(6, input("BP", 51.3, "USD", now, true), input("BP.L", 6.39, "GBP", Date.UTC(2026, 9, 23, 15, 40)), null, now)!.timingNote;
  expect(note).toBe("BP.L is closed, its price from Fri 23 Oct 15:40 UTC, while BP trades: the prices are 2 days 23 h apart.");
});

test("a price in pence is read in pounds, so it compares with the pound's dollar rate", () => {
  const read = pairPriceInput("BP.L", quote({ price: 639, currency: "GBp", marketState: "REGULAR" }))!;
  expect([read.price, read.currency, read.open]).toEqual([6.39, "GBP", true]);
  expect(pairPriceInput("X", quote({ price: 0 }))).toBeNull();
});

test("the pair is read from the quote, else the fundamentals, and only when it is whole", () => {
  const pair = { receipt: "ggal", ratio: 10, ordinary: ["GGAL.BA"] };
  expect(listingDepositaryPair({ quote: quote({ depositaryPair: pair }) })).toEqual({ receipt: "GGAL", ratio: 10, ordinary: ["GGAL.BA"] });
  expect(listingDepositaryPair({ quote: quote({}), fundamentals: { depositaryPair: pair } })?.receipt).toBe("GGAL");
  expect(listingDepositaryPair({ quote: quote({ depositaryPair: { ...pair, ratio: 0 } }) })).toBeNull();
  expect(listingDepositaryPair({ quote: quote({ depositaryPair: { ...pair, ordinary: [] } }) })).toBeNull();
});

test("a CEDEAR states its ratio in its company's shares, from its quote or fundamentals when whole", () => {
  const apple = { listing: "AAPL:BYMA", receipts: 20, shares: 1, company: "Apple Inc.", underlying: "AAPL", listedAt: "2026-09-16" };
  expect(cedearRatioText(listingCedearRatio({ quote: quote({ cedearRatio: apple }) })!)).toBe("20 AAPL:BYMA = 1 Apple Inc. share");
  // 9 BABA CEDEARs are one BABA receipt, which holds 8 Alibaba shares.
  const alibaba = { ...apple, listing: "BABA:BYMA", receipts: 9, shares: 8, company: "Alibaba Group Holding Limited", underlying: "BABA" };
  expect(cedearRatioText(listingCedearRatio({ fundamentals: { cedearRatio: alibaba } })!)).toBe("9 BABA:BYMA = 8 Alibaba Group Holding Limited shares");
  expect(listingCedearRatio({ quote: quote({ cedearRatio: { ...apple, shares: 0 } }) })).toBeNull();
  expect(listingCedearRatio({ quote: quote({}) })).toBeNull();
});

test("the peso's CCL comes from the receipt and the C line, its MEP from the D line, each with its formula", () => {
  const home = input("GGAL.BA", 6260, "ARS", FRI_CLOSE);
  const rates = pesoImpliedRates(10, {
    home,
    receipt: input("GGAL", 37.91, "USD", FRI_CLOSE),
    ccl: input("GGALC.BA", 3.75, "USD", FRI_CLOSE),
    mep: input("GGALD.BA", 4.04, "USD", FRI_CLOSE),
  });
  expect(rates.map((rate) => [rate.label, Math.round(rate.rate), rate.formula])).toEqual([
    ["CCL via GGAL ADR", 1651, "6,260 × 10 / 37.91"],
    ["CCL via GGALC.BA", 1669, "6,260 / 3.75"],
    ["MEP via GGALD.BA", 1550, "6,260 / 4.04"],
  ]);
  // Without a ratio on record the receipt's rate is left out, not guessed; a peso price priced otherwise is no peso rate.
  expect(pesoImpliedRates(null, { home, receipt: input("GGAL", 37.91, "USD", FRI_CLOSE), ccl: null, mep: null })).toEqual([]);
  expect(pesoImpliedRates(10, { home: { ...home, currency: "USD" }, receipt: input("GGAL", 37.91, "USD", FRI_CLOSE), ccl: null, mep: null })).toEqual([]);
});

test("a home line names its receipt's ratio in shares, one share included", () => {
  expect(depositaryPairText({ receipt: "RWEOY", ratio: 1, ordinary: ["RWE.DE"] }, false)).toBe("1 RWEOY ADR = 1 of these shares");
  expect(depositaryPairText({ receipt: "GGAL", ratio: 10, ordinary: ["GGAL.BA"] }, false)).toBe("1 GGAL ADR = 10 of these shares");
  // Each line by its venue, as every other listing is named: the receipt too where its venue is known.
  expect(depositaryPairText({ receipt: "SHEL", ratio: 2, ordinary: ["SHEL.L"] }, false, "NYSE")).toBe("1 SHEL:NYSE ADR = 2 of these shares");
  expect(depositaryPairText({ receipt: "SHEL", ratio: 2, ordinary: ["SHEL.L"] }, true)).toBe("1 ADR = 2 shares of SHEL:LSE");
  expect(depositaryPairText({ receipt: "RIO", ratio: 1, ordinary: ["RIO.L"] }, true)).toBe("1 ADR = 1 share of RIO:LSE");
});

test("a receipt names its home line's class: preferred on B3, units and CPOs on the BMV", () => {
  expect(depositaryPairText({ receipt: "PBR.A", ratio: 2, ordinary: ["PETR4.SA"] }, true)).toBe("1 ADR = 2 preferred shares of PETR4:B3");
  expect(depositaryPairText({ receipt: "ITUB", ratio: 1, ordinary: ["ITUB4.SA"] }, true)).toBe("1 ADR = 1 preferred share of ITUB4:B3");
  expect(depositaryPairText({ receipt: "PBR", ratio: 2, ordinary: ["PETR3.SA"] }, true)).toBe("1 ADR = 2 ordinary shares of PETR3:B3");
  expect(depositaryPairText({ receipt: "FMX", ratio: 10, ordinary: ["FEMSAUBD.MX"] }, true)).toBe("1 ADR = 10 units of FEMSAUBD:BMV");
  expect(depositaryPairText({ receipt: "TV", ratio: 5, ordinary: ["TLEVISACPO.MX"] }, true)).toBe("1 ADR = 5 CPOs of TLEVISACPO:BMV");
  expect(depositaryPairText({ receipt: "WMMVY", ratio: 10, ordinary: ["WALMEX.MX"] }, true)).toBe("1 ADR = 10 ordinary shares of WALMEX:BMV");
});

test("China A/H/D multi-class listings resolve sides and compute D-share discounts vs A and H at spot", () => {
  const haier = ahPairOf({
    listings: [
      { symbol: "600690:SSE", exchange: "SSE", name: "HAIER SMART HOME", primary: true },
      { symbol: "6690:HKEX", exchange: "HKEX", name: "HAIER SMARTHOME", primary: false },
      { symbol: "690D:XETRA", exchange: "XETRA", name: "HAIER SMART HOME CO.D YC1", primary: false },
    ],
  })!;
  expect(haier).toEqual({ a: "600690:SSE", h: "6690:HKEX", d: "690D:XETRA" });
  expect(ahPairSide(haier, "690D:XETRA")).toBe("d");
  expect(ahPairSide(haier, "6690", "HKEX")).toBe("h");
  expect(ahPairSide(haier, "600690.SS")).toBe("a");
  // Non-China Xetra issuer without an A-share does not form a China share-class pair.
  expect(ahPairOf({ listings: [{ symbol: "SAP:XETRA", exchange: "XETRA", name: "SAP", primary: true }] })).toBeNull();

  // USD per currency unit: EUR=1.05, CNY=0.14, HKD=0.128 -> EUR/CNY=7.5, EUR/HKD=8.203125, CNY/HKD=1.09375
  const eurCny = ahSpotFromUsdValues({ rate: 1.05, asOf: FRI_CLOSE }, { rate: 0.14, asOf: FRI_CLOSE })!;
  const eurHkd = ahSpotFromUsdValues({ rate: 1.05, asOf: FRI_CLOSE }, { rate: 0.128, asOf: FRI_CLOSE })!;
  const cnyHkd = ahSpotFromUsdValues({ rate: 0.14, asOf: FRI_CLOSE }, { rate: 0.128, asOf: FRI_CLOSE })!;
  expect(eurCny.rate).toBeCloseTo(7.5, 4);
  expect(eurHkd.rate).toBeCloseTo(8.203125, 4);

  const dComp = compareDSharePair(
    input("690D:XETRA", 1.8, "EUR", FRI_CLOSE),
    input("600690:SSE", 21.6, "CNY", FRI_CLOSE),
    input("6690:HKEX", 21.0, "HKD", FRI_CLOSE),
    { eurCny, eurHkd },
    FRI_CLOSE,
  )!;
  expect(dComp.dInCny).toBeCloseTo(13.5, 4);
  expect(dComp.vsAPercent).toBeCloseTo(-37.5, 2);
  expect(dComp.dInHkd).toBeCloseTo(14.7656, 3);
  expect(dComp.vsHPercent).toBeCloseTo(-29.69, 2);

  const ahComp = compareAhPair(input("6690:HKEX", 21.0, "HKD", FRI_CLOSE), input("600690:SSE", 21.6, "CNY", FRI_CLOSE), cnyHkd, FRI_CLOSE)!;
  expect(ahComp.aInHkd).toBeCloseTo(23.625, 3);
  expect(ahComp.premiumPercent).toBeCloseTo(-11.11, 2);
});

test("controlled spot rate helpers flag ARS FX pairs and base-currency conversions consistently", () => {
  expect(controlledSpotRate(["SGD", "ARS"])).toEqual({ currency: "ARS", kind: "official wholesale" });
  expect(controlledSpotRate(["USD", "BRL"])).toBeNull();
  expect(controlledSpotRateNote(["USD", "EUR", "ARS"])).toBe("ARS rate is the official wholesale rate.");
  expect(fxSymbolSpotRate("USDARS=X")).toEqual({ currency: "ARS", kind: "official wholesale" });
  expect(fxSymbolSpotRate("SGDARS=X")).toEqual({ currency: "ARS", kind: "official wholesale" });
  expect(fxSymbolSpotRate("SGD/ARS")).toEqual({ currency: "ARS", kind: "official wholesale" });
  expect(fxSymbolSpotRate("ARS=X")).toEqual({ currency: "ARS", kind: "official wholesale" });
  expect(fxSymbolSpotRate("ARS", "CSE")).toBeNull();
  expect(fxSymbolSpotRate("USDBRL=X")).toBeNull();

  const rates = new Map([
    ["USD", { rate: 1, asOf: FRI_CLOSE }],
    ["ARS", { rate: 1 / 1622.29, asOf: FRI_CLOSE }],
    ["BRL", { rate: 1 / 5.75, asOf: FRI_CLOSE }],
  ]);
  expect(baseCurrencyFiguresNote("ARS", "USD", rates)).toContain("USD/ARS 1622.29 (official wholesale)");
  expect(baseCurrencyFiguresNote("BRL", "USD", rates)).not.toContain("official wholesale");
});
