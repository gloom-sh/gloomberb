import { describe, expect, test } from "bun:test";
import { strToU8, zipSync } from "fflate";
import { readFileSync } from "fs";
import { join } from "path";
import {
  decodePositionsFile,
  MAX_IBKR_SCOPE_ROWS,
  MAX_IBKR_ZERO_SUMMARY_LOOKUPS,
  MAX_IMPORT_POSITIONS,
  parsePositionsBytes,
  parsePositionsFile,
  PositionsFileError,
  readCusip,
  readIsin,
  SKIP_REASONS,
  type PositionsFile,
} from "./parse";

const NOW = new Date("2025-02-01T12:00:00Z");

/** A fixture as its bytes: the encoding (Windows-1252 for the German banks) and the format are the file's to say. */
function fixture(name: string): PositionsFile {
  return parsePositionsBytes(new Uint8Array(readFileSync(join(import.meta.dir, "fixtures", name))), new Date("2026-12-01T12:00:00Z"));
}

/** symbol → [shares, avg cost, currency, purchase date] */
function positions(file: PositionsFile) {
  return Object.fromEntries(file.positions.map((position) => [position.symbol, [position.shares, position.avgCost, position.currency, position.dateAcquired]]));
}

/** symbol → [ISIN, WKN, venue, listing currency, ticker]: what picks the listing of a position named by ISIN. */
function listings(file: PositionsFile) {
  return Object.fromEntries(file.positions.map((position) => [position.symbol, [position.isin, position.wkn, position.exchange, position.listingCurrency, position.ticker]]));
}

function skipped(file: PositionsFile) {
  return file.skipped.map((row) => [row.label, row.reason]);
}

describe("broker exports", () => {
  test("blank fields join the first compatible set before independent lookups", () => {
    for (const [first, second] of [["EUR", "USD"], ["USD", "EUR"]]) {
      const file = parsePositionsFile([
        "Symbol,ISIN,Exchange,Shares,Price Currency",
        `AAPL,US0378331005,NASDAQ,1,${first}`,
        `AAPL,US0378331005,NASDAQ,2,${second}`,
        ",US0378331005,,3,",
        `AAPL,US0378331005,NASDAQ,4,${second}`,
        "AAPL,,NASDAQ,5,",
      ].join("\n"), NOW);
      expect(file.positions.map(({ setId, lines }) => [setId, lines])).toEqual([
        [2, [2]], [3, [3, 5]], [2, [4]], [6, [6]],
      ]);
    }
  });

  test("named Flex currencies override broker defaults for position values", () => {
    const file = parsePositionsFile([
      "CurrencyPrimary,Symbol,ListingExchange,Position,CostBasisPrice,Cost Currency,Trading Currency",
      "HKD,0700,HKEX,8,35,USD,HKD",
    ].join("\n"), NOW);
    expect(file.positions[0]).toMatchObject({ currency: "USD", listingCurrency: "HKD", shares: 8, avgCost: 35 });
    const rollup = parsePositionsFile([
      "CurrencyPrimary,Symbol,Position,Cost Currency,Trading Currency,LevelOfDetail",
      "HKD,0700,8,USD,HKD,SUMMARY",
      "HKD,0700,8,CNY,HKD,LOT",
    ].join("\n"), NOW);
    expect(rollup.positions).toHaveLength(1);
    expect(rollup.positions[0]).toMatchObject({ currency: "USD", listingCurrency: "HKD", shares: 8 });
  });

  test("Flex refuses conflicting venues before a summary can hide a lot or leave a partial holding", () => {
    const header = "ClientAccountID,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail";
    const read = (...rows: string[]) => parsePositionsFile([header, ...rows].join("\n"), NOW);
    const summary = "A,SAP,DE0007164600,7,EUR,XETRA,SUMMARY";
    const lot = "A,SAP,DE0007164600,3,EUR,TRADEGATE,LOT";
    const other = "B,SAP,DE0007164600,2,EUR,XETRA,LOT";
    const apple = "A,AAPL,US0378331005,8,USD,NASDAQ,SUMMARY";
    for (const rows of [
      [summary, lot, other],
      [summary, lot, other.replace("SAP", "SAP.DE")],
      [summary, lot, "B,SAP,DE0007164600,11,EUR,FWB2,LOT", "C,SAP.F,DE0007164600,2,EUR,FWB2,LOT"],
      [summary.replace("SAP", "SAP.DE"), lot.replace("SAP", "SAP.DE"), "B,SAP,,2,EUR,XETRA,LOT"],
      [summary.replace("SAP", ""), lot.replace("SAP", ""), other],
      [summary.replace("XETRA", "SMART"), lot, lot.replace("TRADEGATE", "XETRA")],
    ]) {
      for (const order of [[...rows, apple], [apple, ...rows.toReversed()]]) {
        expect(() => read(...order)).toThrow(/Export one level of detail or split the file by listing venue/);
      }
    }
    expect(read(summary, lot.replace("TRADEGATE", "XETRA"), other).positions).toMatchObject([{ shares: 9 }]);
    expect(read(summary, lot.replace("A,", "B,")).positions.map((p) => p.shares)).toEqual([7, 3]);
    expect(read(lot, other).positions.map((p) => p.shares)).toEqual([3, 2]);
    const counter = "A,80700,KYG875721634,9,CNY,HKEX,LOT";
    for (const route of ["SMART", ""]) {
      const routed = `A,700,KYG875721634,7,HKD,${route},SUMMARY`;
      const hk = "A,700,KYG875721634,7,HKD,HKEX,LOT";
      for (const rows of [[routed, hk], [hk, routed]]) {
        expect(read(...rows, counter).positions).toMatchObject([{ shares: 7 }, { ticker: "80700:HKG", shares: 9 }]);
      }
    }
  });

  test("a Flex summary retains the suppressed lot's venue across sections", () => {
    const header = "ClientAccountID,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail";
    const summary = "A,SAP,DE0007164600,7,EUR,,SUMMARY";
    const xetra = "A,SAP,DE0007164600,7,EUR,XETRA,LOT";
    const tradegate = "A,SAP,DE0007164600,3,EUR,TRADEGATE,LOT";
    const standalone = parsePositionsFile([header, summary, xetra].join("\n"), NOW);
    expect(standalone.positions).toMatchObject([{ exchange: null, shares: 7 }]);
    for (const lines of [[header, summary, xetra, header, tradegate], [header, tradegate, header, xetra, summary]]) {
      const file = parsePositionsFile(lines.join("\n"), NOW);
      expect(file.positions.map((p) => [p.exchange, p.shares]).sort()).toEqual([["TRADEGATE", 3], ["XETRA", 7]]);
    }
  });

  test("a Flex summary cannot hide a lot under a repeated header", () => {
    const header = "ClientAccountID,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail";
    const berkshire = parsePositionsFile([
      header, "A,BRK B,,2,USD,NYSE,SUMMARY",
      header, "A,BRK B,US0846707026,2,USD,NYSE,LOT",
    ].join("\n"), NOW);
    expect(berkshire.skipped.map((row) => row.kind)).toEqual(["notSymbol"]);
    expect(berkshire.positions).toHaveLength(1);
    expect(berkshire.positions).toMatchObject([{ isin: "US0846707026", shares: 2 }]);
    const blank = parsePositionsFile([
      header, "A,BRK B,US0846707026,,USD,NYSE,SUMMARY",
      header, "A,US0846707026,US0846707026,2,USD,NYSE,LOT",
    ].join("\n"), NOW);
    expect(blank.positions.map((row) => row.shares)).toEqual([2]);
    const sap = parsePositionsFile([
      header, "A,SAP,DE0007164600,7,EUR,XETRA,SUMMARY",
      header, "A,SAP,DE0007164600,3,EUR,TRADEGATE,LOT",
    ].join("\n"), NOW);
    expect(sap.positions.map((row) => [row.exchange, row.shares])).toEqual([["XETRA", 7], ["TRADEGATE", 3]]);
  });

  test("Flex reconciles proven account/model rollups, refuses ambiguous overlaps, and keeps distinct scopes and listings", () => {
    const header = "ClientAccountID,Model,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail";
    const reordered = "LevelOfDetail,ListingExchange,CurrencyPrimary,Position,ISIN,Symbol,Model,ClientAccountID";
    const scopeGuidance = /summary and lot overlap.*Export one level of detail/i;
    const read = (...lines: string[]) => parsePositionsFile(lines.join("\n"), NOW);
    const totalShares = (file: PositionsFile) => file.positions.reduce((sum, p) => sum + p.shares, 0);

    // Core reproduction: blank Model SMART SUMMARY + named Model HKEX LOT refused regardless of quantity or order.
    const summaryBlank = "A,,700,KYG875721634,7,HKD,SMART,SUMMARY";
    const lotCore7 = "A,Core,700,KYG875721634,7,HKD,HKEX,LOT";
    const lotCore4 = "A,Core,700,KYG875721634,4,HKD,HKEX,LOT";
    const lotBlank7 = "A,,700,KYG875721634,7,HKD,HKEX,LOT";
    const lotBlank4 = "A,,700,KYG875721634,4,HKD,HKEX,LOT";
    const lotCore3 = "A,Core,700,KYG875721634,3,HKD,HKEX,LOT";
    const summaryCore7 = "A,Core,700,KYG875721634,7,HKD,SMART,SUMMARY";
    const summaryGrowth5 = "A,Growth,700,KYG875721634,5,HKD,SMART,SUMMARY";
    const lotGrowth5 = "A,Growth,700,KYG875721634,5,HKD,HKEX,LOT";
    const apple = "A,,AAPL,US0378331005,8,USD,NASDAQ,SUMMARY";

    for (const bad of [
      [summaryBlank, lotCore7],
      [summaryBlank, lotCore4],
      [summaryBlank, lotBlank4, lotCore3],
      [summaryBlank.replace(",7,", ",12,"), lotCore7, lotGrowth5],
      [summaryCore7, lotBlank7],
      [summaryCore7, lotBlank4],
      [summaryBlank, summaryCore7, lotCore7],
      [summaryBlank, lotBlank7.replace(",LOT", ",")],
      [summaryBlank, summaryBlank.replace("SMART", "HKEX")],
      [summaryBlank, ",,700,KYG875721634,7,HKD,HKEX,LOT"],
      // Contradictory totals or opposite directions under a proven same-scope SUMMARY must refuse.
      [summaryCore7, lotCore4, lotCore4],
      [summaryCore7, "A,Core,700,KYG875721634,8,HKD,HKEX,LOT"],
      [summaryCore7, "A,Core,700,KYG875721634,-4,HKD,HKEX,LOT"],
      [summaryCore7, "A,Core,700,KYG875721634,10,HKD,HKEX,LOT", "A,Core,700,KYG875721634,-3,HKD,HKEX,LOT"],
      ["A,Core,700,KYG875721634,-7,HKD,HKEX,SUMMARY", lotCore4],
      ["A,Core,700,KYG875721634,-7,HKD,HKEX,SUMMARY", "A,Core,700,KYG875721634,-4,HKD,HKEX,LOT", "A,Core,700,KYG875721634,-4,HKD,HKEX,LOT"],
    ]) {
      for (const order of [[...bad, apple], [apple, ...bad.toReversed()]]) {
        expect(() => read(header, ...order)).toThrow(scopeGuidance);
      }
    }

    // Proven same-scope rollups (blank or named model, full or partial lots, any row or column order).
    for (const [a, b] of [
      [summaryBlank, lotBlank7],
      [summaryBlank, lotBlank4],
      [summaryCore7, lotCore7],
      [summaryCore7, lotCore4],
    ] as const) {
      for (const rows of [[a, b], [b, a]]) {
        expect(read(header, ...rows).positions).toMatchObject([{ shares: 7, ibkrLotVenues: ["HKEX"] }]);
        const flipped = rows.map((row) => row.split(",").toReversed().join(","));
        expect(read(reordered, ...flipped).positions).toMatchObject([{ shares: 7, ibkrLotVenues: ["HKEX"] }]);
      }
    }
    expect(read(header, summaryCore7, lotCore4, lotCore3).positions).toMatchObject([{ shares: 7, ibkrLotVenues: ["HKEX"] }]);
    expect(read(header, "A,Core,700,KYG875721634,-7,HKD,SMART,SUMMARY", "A,Core,700,KYG875721634,-4,HKD,HKEX,LOT").positions)
      .toMatchObject([{ shares: -7, ibkrLotVenues: ["HKEX"] }]);
    expect(() => read(reordered, summaryBlank.split(",").toReversed().join(","), lotCore7.split(",").toReversed().join(",")))
      .toThrow(scopeGuidance);

    // Distinct accounts, distinct named models, and single-level-of-detail exports are retained.
    for (const [rows, expected] of [
      [[summaryBlank, "B,Core,700,KYG875721634,5,HKD,HKEX,LOT"], 12],
      [[summaryCore7, lotGrowth5], 12],
      [[summaryCore7, lotCore4, summaryGrowth5, lotGrowth5], 12],
      [[summaryCore7, lotCore4, "A,Independent,700,KYG875721634,4,HKD,SMART,SUMMARY", "A,Independent,700,KYG875721634,4,HKD,HKEX,LOT"], 11],
      [[summaryBlank, lotBlank4, "B,Core,700,KYG875721634,5,HKD,SMART,SUMMARY", "B,Core,700,KYG875721634,5,HKD,HKEX,LOT"], 12],
      [[summaryBlank, summaryCore7.replace(",7,", ",4,")], 11],
      [[lotBlank4, lotCore3], 7],
    ] as const) {
      for (const order of [rows, [...rows].toReversed()]) {
        expect(totalShares(read(header, ...order))).toBe(expected);
      }
    }

    // Omitted vs blank fields and repeated/reordered headers.
    const noModelHeader = "ClientAccountID,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail";
    const noDetailHeader = "ClientAccountID,Model,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange";
    for (const sections of [
      [header, summaryBlank, noModelHeader, "A,700,KYG875721634,7,HKD,HKEX,LOT"],
      [noModelHeader, "A,700,KYG875721634,7,HKD,SMART,SUMMARY", header, lotCore7],
      [header, summaryBlank, reordered, lotBlank7.split(",").toReversed().join(",")],
      [header, summaryBlank, reordered, lotBlank4.split(",").toReversed().join(",")],
      [header, summaryBlank, reordered, lotCore7.split(",").toReversed().join(",")],
      [header, summaryBlank, header, summaryCore7],
      [header, summaryBlank, noDetailHeader, "A,,700,KYG875721634,7,HKD,HKEX"],
      ["Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail", "700,KYG875721634,7,HKD,SMART,SUMMARY",
        "Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail", "700,KYG875721634,7,HKD,HKEX,LOT"],
    ]) {
      expect(() => read(...sections)).toThrow(scopeGuidance);
    }
    expect(totalShares(read(header, summaryCore7, reordered, lotGrowth5.split(",").toReversed().join(",")))).toBe(12);
    expect(totalShares(read(header, summaryBlank, reordered, "LOT,HKEX,HKD,5,KYG875721634,700,Core,B"))).toBe(12);

    // Account aliases: equal alias-only labels do not prove one account (separate IDs can share an alias),
    // distinct aliases stay distinct, and ClientAccountID proves reconciliation or distinctness.
    const aliasOnly = "AcctAlias,Model,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail";
    expect(() => read(aliasOnly, "Main,,700,KYG875721634,7,HKD,SMART,SUMMARY", "Main,,700,KYG875721634,4,HKD,HKEX,LOT")).toThrow(scopeGuidance);
    expect(() => read(aliasOnly, "Main,,700,KYG875721634,7,HKD,SMART,SUMMARY", "Main,,700,KYG875721634,7,HKD,HKEX,LOT")).toThrow(scopeGuidance);
    expect(() => read(aliasOnly, ",,700,KYG875721634,7,HKD,SMART,SUMMARY", ",,700,KYG875721634,4,HKD,HKEX,LOT")).toThrow(scopeGuidance);
    expect(() => read(aliasOnly, "Main,,700,KYG875721634,7,HKD,SMART,SUMMARY", "Main,,700,KYG875721634,5,HKD,HKEX,SUMMARY")).toThrow(scopeGuidance);
    expect(() => read(header, ",,700,KYG875721634,7,HKD,SMART,SUMMARY", ",,700,KYG875721634,4,HKD,HKEX,LOT")).toThrow(scopeGuidance);
    expect(totalShares(read(aliasOnly, "Main,,700,KYG875721634,4,HKD,HKEX,LOT", "Main,,700,KYG875721634,3,HKD,HKEX,LOT"))).toBe(7);
    expect(totalShares(read(aliasOnly, "Main,,700,KYG875721634,7,HKD,SMART,SUMMARY", "IRA,Core,700,KYG875721634,5,HKD,HKEX,LOT"))).toBe(12);
    expect(() => read(aliasOnly, "Main,,700,KYG875721634,7,HKD,SMART,SUMMARY", ",,700,KYG875721634,5,HKD,HKEX,LOT")).toThrow(scopeGuidance);
    expect(() => read(aliasOnly, "Main,,700,KYG875721634,7,HKD,SMART,SUMMARY", "Main,Core,700,KYG875721634,7,HKD,HKEX,LOT")).toThrow(scopeGuidance);

    const idAndAlias = "ClientAccountID,AccountAlias,Model,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail";
    expect(read(idAndAlias, "A,Main,,700,KYG875721634,7,HKD,SMART,SUMMARY", "A,Main,,700,KYG875721634,4,HKD,HKEX,LOT").positions)
      .toMatchObject([{ shares: 7 }]);
    expect(read(idAndAlias, "A,Main,,700,KYG875721634,7,HKD,SMART,SUMMARY", "A,,,700,KYG875721634,4,HKD,HKEX,LOT").positions)
      .toMatchObject([{ shares: 7 }]);
    expect(totalShares(read(idAndAlias, "A,Main,,700,KYG875721634,7,HKD,SMART,SUMMARY", "B,Main,,700,KYG875721634,5,HKD,HKEX,LOT"))).toBe(12);
    expect(() => read(idAndAlias, "A,Main,,700,KYG875721634,7,HKD,SMART,SUMMARY", "A,Trust,,700,KYG875721634,7,HKD,HKEX,LOT")).toThrow(scopeGuidance);
    expect(() => read(idAndAlias, "A,Main,,700,KYG875721634,7,HKD,SMART,SUMMARY", ",Main,,700,KYG875721634,7,HKD,HKEX,LOT")).toThrow(scopeGuidance);
    expect(() => read(idAndAlias, "A,,,700,KYG875721634,7,HKD,SMART,SUMMARY", ",Main,,700,KYG875721634,7,HKD,HKEX,LOT")).toThrow(scopeGuidance);
    expect(() => read(header, summaryBlank, aliasOnly, "Main,,700,KYG875721634,7,HKD,HKEX,LOT")).toThrow(scopeGuidance);
    // AccountID / ModelCode aliases and conflicting duplicate account columns on a single row.
    const altHeader = "AccountID,ModelCode,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail";
    expect(read(altHeader, "A,Core,700,KYG875721634,7,HKD,SMART,SUMMARY", "A,Core,700,KYG875721634,4,HKD,HKEX,LOT").positions)
      .toMatchObject([{ shares: 7 }]);
    expect(() => read(altHeader, "A,,700,KYG875721634,7,HKD,SMART,SUMMARY", "A,Core,700,KYG875721634,7,HKD,HKEX,LOT"))
      .toThrow(scopeGuidance);
    expect(() => read(
      "ClientAccountID,AccountID,Model,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail",
      "A,B,,700,KYG875721634,7,HKD,SMART,SUMMARY",
      "A,A,,700,KYG875721634,7,HKD,HKEX,LOT",
    )).toThrow(scopeGuidance);

    // Venue, issuer (ISIN / Conid), and currency controls stay distinct even across blank vs named Model.
    const distinctVenue = read(header, "A,,SAP,DE0007164600,7,EUR,XETRA,SUMMARY", "A,Core,SAP,DE0007164600,3,EUR,FWB2,LOT");
    expect(distinctVenue.positions.map((p) => [p.exchange, p.shares])).toEqual([["XETRA", 7], ["FWB2", 3]]);
    const distinctIssuer = read(header, summaryBlank, "A,Core,700,KYG017191142,5,HKD,HKEX,LOT");
    expect(distinctIssuer.positions.map((p) => [p.isin, p.shares])).toEqual([["KYG875721634", 7], ["KYG017191142", 5]]);
    const distinctConid = read(
      "ClientAccountID,Model,Symbol,Conid,Position,CurrencyPrimary,ListingExchange,LevelOfDetail",
      "A,,ABC,111,7,USD,SMART,SUMMARY",
      "A,Core,ABC,222,5,USD,NASDAQ,LOT",
    );
    expect(distinctConid.positions.map((p) => p.shares)).toEqual([7, 5]);
    const distinctCurrency = read(header, summaryBlank, "A,Core,80700,KYG875721634,9,CNY,HKEX,LOT");
    expect(distinctCurrency.positions.map((p) => [p.currency, p.shares])).toEqual([["HKD", 7], ["CNY", 9]]);
    const distinctCcySameSymbol = read(header, summaryBlank, "A,Core,700,KYG875721634,5,USD,HKEX,LOT");
    expect(distinctCcySameSymbol.positions.map((p) => [p.currency, p.shares])).toEqual([["HKD", 7], ["USD", 5]]);

    // Explicit symbol venue qualifiers (e.g. ABC.HK vs ABC.SI, SAP.DE vs SAP.AS) stay distinct without altering quote hints.
    const qualHeader = "ClientAccountID,Model,Symbol,Position,LevelOfDetail";
    for (const rows of [
      ["A,Core,ABC.HK,7,SUMMARY", "A,Core,ABC.SI,4,LOT"],
      ["A,Core,ABC.SI,4,LOT", "A,Core,ABC.HK,7,SUMMARY"],
    ]) {
      const qualified = read(qualHeader, ...rows);
      expect(qualified.positions.map((p) => [p.symbol, p.exchange, p.shares]).sort()).toEqual([
        ["ABC:HKG", "HKG", 7],
        ["ABC:SGX", "SGX", 4],
      ]);
    }
    expect(read(qualHeader, "A,Core,ABC.HK,7,SUMMARY", "A,Core,ABC.HK,4,LOT").positions)
      .toMatchObject([{ symbol: "ABC:HKG", exchange: "HKG", shares: 7 }]);
    expect(read(qualHeader, "A,Core,ABC.HK,7,SUMMARY", "A,Core,ABC:HKEX,4,LOT").positions)
      .toMatchObject([{ symbol: "ABC:HKG", exchange: "HKG", shares: 7 }]);
    expect(() => read(qualHeader, "A,Core,ABC.HK,7,SUMMARY", "A,Core,ABC.HK,4,LOT", "A,Core,ABC.HK,4,LOT")).toThrow(scopeGuidance);
    const euroSuffix = read(qualHeader, "A,Core,SAP.DE,7,SUMMARY", "A,Core,SAP.AS,4,LOT");
    expect(euroSuffix.positions).toMatchObject([
      { symbol: "SAP.DE", exchange: null, ibkrSymbolVenues: ["XETRA"], shares: 7 },
      { symbol: "SAP.AS", exchange: null, ibkrSymbolVenues: ["AMS"], shares: 4 },
    ]);

    // Zero-share SUMMARY keeps scope evidence for overlap checks without importing standalone zero positions.
    for (const rows of [
      ["A,Core,AAPL,0,SUMMARY", "A,Core,AAPL,4,LOT"],
      ["A,Core,AAPL,4,LOT", "A,Core,AAPL,0,SUMMARY"],
      ["A,,AAPL,0,SUMMARY", "A,Core,AAPL,4,LOT"],
      ["A,Core,AAPL,0,SUMMARY", "A,Core,AAPL,4,SUMMARY"],
    ]) {
      expect(() => read(qualHeader, ...rows, "A,Core,0700,7,SUMMARY")).toThrow(scopeGuidance);
      expect(() => read(qualHeader, "A,Core,0700,7,SUMMARY", ...rows)).toThrow(scopeGuidance);
    }
    expect(() => read(qualHeader, "A,Core,AAPL,0,SUMMARY", qualHeader, "A,Core,AAPL,4,LOT")).toThrow(scopeGuidance);
    const standaloneZero = read(qualHeader, "A,Core,AAPL,0,SUMMARY", "A,Core,0700,7,SUMMARY");
    expect(standaloneZero.positions).toMatchObject([{ symbol: "0700", shares: 7 }]);
    expect(standaloneZero.skipped).toMatchObject([{ label: "AAPL", kind: "zero" }]);
    expect(read(qualHeader, "A,Core,AAPL,0,SUMMARY", "A,Core,AAPL,0,LOT", "A,Core,0700,7,SUMMARY").positions)
      .toMatchObject([{ symbol: "0700", shares: 7 }]);
    expect(read(qualHeader, "A,Core,AAPL,0,SUMMARY", "A,Growth,AAPL,4,LOT").positions)
      .toMatchObject([{ symbol: "AAPL", shares: 4 }]);

    // Market-wide US/CN ListingExchange labels preserve both market and explicit symbol venue constraints without changing quote hints.
    for (const rows of [
      ["A,Core,AAPL:NASDAQ,US0378331005,7,USD,US,SUMMARY", "A,Growth,AAPL:NYSE,US0378331005,4,USD,US,LOT"],
      ["A,Growth,AAPL:NYSE,US0378331005,4,USD,US,LOT", "A,Core,AAPL:NASDAQ,US0378331005,7,USD,US,SUMMARY"],
    ]) {
      const marketQualified = read(header, ...rows);
      expect(marketQualified.positions.map((p) => [p.symbol, p.exchange, p.ibkrSymbolVenues, p.shares]).sort()).toEqual([
        ["AAPL:NASDAQ", "US", ["NASDAQ"], 7],
        ["AAPL:NYSE", "US", ["NYSE"], 4],
      ]);
    }
    const suppressedMarketLot = read(
      header,
      "A,Core,AAPL:NASDAQ,US0378331005,7,USD,US,SUMMARY",
      "A,Core,AAPL:NASDAQ,US0378331005,4,USD,US,LOT",
    );
    expect(suppressedMarketLot.positions).toMatchObject([
      { symbol: "AAPL:NASDAQ", exchange: "US", ibkrLotVenues: ["US", "NASDAQ"], ibkrSymbolVenues: ["NASDAQ"], shares: 7 },
    ]);
    // Keep the explicit symbol and market constraints on their own row in either order.
    for (const rows of [
      ["A,Core,AAPL:NASDAQ,US0378331005,7,USD,US,SUMMARY", "B,Core,,US0378331005,2,USD,,LOT"],
      ["B,Core,,US0378331005,2,USD,,LOT", "A,Core,AAPL:NASDAQ,US0378331005,7,USD,US,SUMMARY"],
    ]) {
      expect(read(header, ...rows).positions.sort((a, b) => b.shares - a.shares)).toMatchObject([
        { ticker: "AAPL:NASDAQ", exchange: "US", ibkrSymbolVenues: ["NASDAQ"], shares: 7 },
        { ticker: null, exchange: null, shares: 2 },
      ]);
    }
    const cnQualified = read(
      header,
      "A,Core,600519.SS,CNE0000018R8,7,CNY,CN,SUMMARY",
      "A,Growth,600519.SZ,CNE0000018R8,4,CNY,CN,LOT",
    );
    expect(cnQualified.positions.map((p) => [p.symbol, p.exchange, p.ibkrSymbolVenues, p.shares]).sort()).toEqual([
      ["600519.SS", "CN", ["SSE"], 7],
      ["600519.SZ", "CN", ["SZSE"], 4],
    ]);
  });

  test("Flex bounds raw scope rows and distinct zero-summary lookups while handling large valid multi-lot exports fast", () => {
    const header = "ClientAccountID,Model,Symbol,Position,CurrencyPrimary,ListingExchange,LevelOfDetail";

    // Large valid synthetic export: 250 symbols x 2 accounts x 2 named models x (1 SUMMARY + 5 LOTs) = 6,000 rows,
    // plus 400 zero-share SUMMARY rows across 20 distinct closed symbols.
    const validLines = [header];
    for (let s = 0; s < 250; s += 1) {
      const sym = `SYM${s}`;
      for (const acct of ["A", "B"]) {
        for (const model of ["Core", "Growth"]) {
          validLines.push(`${acct},${model},${sym},5,USD,NASDAQ,SUMMARY`);
          for (let lot = 0; lot < 5; lot += 1) validLines.push(`${acct},${model},${sym},1,USD,NASDAQ,LOT`);
        }
      }
    }
    for (let z = 0; z < 400; z += 1) {
      validLines.push(`A${z},Core,CLOSED${z % 20},0,USD,NASDAQ,SUMMARY`);
    }
    const validStarted = performance.now();
    const validFile = parsePositionsFile(validLines.join("\n"), NOW);
    expect(performance.now() - validStarted).toBeLessThan(2_000);
    expect(validFile.positions).toHaveLength(250);
    expect(validFile.positions[0]).toMatchObject({ symbol: "SYM0", shares: 20 });
    expect(validFile.positions.at(-1)).toMatchObject({ symbol: "SYM249", shares: 20 });
    expect(validFile.ibkrZeroSummaries).toHaveLength(400);

    // Zero/zero pair-scan check: 4,000 zero SUMMARY rows on one symbol across distinct accounts parse linearly.
    const manyZeros = [header, "A0,Core,MSFT,7,USD,NASDAQ,SUMMARY"];
    for (let i = 0; i < 4_000; i += 1) manyZeros.push(`Z${i},Core,AAPL,0,USD,NASDAQ,SUMMARY`);
    const zerosStarted = performance.now();
    const zerosFile = parsePositionsFile(manyZeros.join("\n"), NOW);
    expect(performance.now() - zerosStarted).toBeLessThan(2_000);
    expect(zerosFile.positions).toMatchObject([{ symbol: "MSFT", shares: 7 }]);
    expect(zerosFile.ibkrZeroSummaries).toHaveLength(4_000);

    // Raw IBKR scope row bound: > MAX_IBKR_SCOPE_ROWS raw LOT rows on one symbol refuse explicitly before reconciliation.
    const tooManyRaw = [header];
    for (let i = 0; i <= MAX_IBKR_SCOPE_ROWS; i += 1) tooManyRaw.push("A,Core,AAPL,1,USD,NASDAQ,LOT");
    const rawStarted = performance.now();
    expect(() => parsePositionsFile(tooManyRaw.join("\n"), NOW)).toThrow(/more than 25,000 position rows.*Export summary rows only/i);
    expect(performance.now() - rawStarted).toBeLessThan(2_000);

    // Distinct zero-summary lookup bound: > MAX_IBKR_ZERO_SUMMARY_LOOKUPS distinct zero listings with open positions refuse explicitly.
    const tooManyZeros = [header, "A,Core,AAPL,4,USD,NASDAQ,LOT"];
    for (let i = 0; i <= MAX_IBKR_ZERO_SUMMARY_LOOKUPS; i += 1) tooManyZeros.push(`A,Core,ZERO${i},0,USD,NASDAQ,SUMMARY`);
    expect(() => parsePositionsFile(tooManyZeros.join("\n"), NOW)).toThrow(/distinct zero-share summary listings.*Filter out closed zero positions/i);

    // Concentrated busy-symbol duplicate SUMMARY + LOT right at MAX_IBKR_SCOPE_ROWS (25,000 rows):
    // must detect duplicates before expanding S * L summary-to-lot references (both row orders).
    const half = Math.floor(MAX_IBKR_SCOPE_ROWS / 2);
    const dupSummaries = Array.from({ length: half }, () => "A,Core,AAPL,7,USD,NASDAQ,SUMMARY");
    const dupLots = Array.from({ length: half }, () => "A,Core,AAPL,1,USD,NASDAQ,LOT");
    for (const body of [[...dupSummaries, ...dupLots], [...dupLots, ...dupSummaries]]) {
      const started = performance.now();
      expect(() => parsePositionsFile([header, ...body].join("\n"), NOW)).toThrow(/summary and lot overlap/i);
      expect(performance.now() - started).toBeLessThan(2_000);
    }

    // Concentrated busy-symbol zero SUMMARY + LOT at 25,000 rows refuses fast without S * L expansion.
    const zeroSummaries = Array.from({ length: half }, () => "A,Core,AAPL,0,USD,NASDAQ,SUMMARY");
    const zeroBusyStarted = performance.now();
    expect(() => parsePositionsFile([header, ...zeroSummaries, ...dupLots].join("\n"), NOW)).toThrow(/summary and lot overlap/i);
    expect(performance.now() - zeroBusyStarted).toBeLessThan(2_000);

    // Concentrated busy-symbol distinct-Conid SUMMARYs + blank-Conid LOTs (20,000 rows) refuses fast.
    const conidHeader = "ClientAccountID,Model,Symbol,Conid,Position,CurrencyPrimary,ListingExchange,LevelOfDetail";
    const conidConflictLines = [conidHeader];
    for (let i = 0; i < 10_000; i += 1) conidConflictLines.push(`A,Core,AAPL,${i + 1},7,USD,NASDAQ,SUMMARY`);
    for (let i = 0; i < 10_000; i += 1) conidConflictLines.push("A,Core,AAPL,,1,USD,NASDAQ,LOT");
    const conidConflictStarted = performance.now();
    expect(() => parsePositionsFile(conidConflictLines.join("\n"), NOW)).toThrow(/summary and lot overlap/i);
    expect(performance.now() - conidConflictStarted).toBeLessThan(2_000);

    // Concentrated busy-symbol conflicting venues with many duplicates still preserves #3506 venue-conflict priority.
    const venueBusyLines = [header];
    for (let i = 0; i < 5_000; i += 1) venueBusyLines.push("A,Core,SAP,7,EUR,XETRA,SUMMARY");
    for (let i = 0; i < 5_000; i += 1) venueBusyLines.push("A,Core,SAP,1,EUR,TRADEGATE,LOT");
    const venueBusyStarted = performance.now();
    expect(() => parsePositionsFile(venueBusyLines.join("\n"), NOW)).toThrow(/Export one level of detail or split the file by listing venue/i);
    expect(performance.now() - venueBusyStarted).toBeLessThan(2_000);

    // Concentrated valid busy-symbol multi-account export: 1,500 accounts x (1 SUMMARY + 5 LOTs) + 4,000 distinct-account zeros.
    const busyValidLines = [header];
    for (let a = 0; a < 1_500; a += 1) {
      busyValidLines.push(`A${a},Core,AAPL,5,USD,NASDAQ,SUMMARY`);
      for (let l = 0; l < 5; l += 1) busyValidLines.push(`A${a},Core,AAPL,1,USD,NASDAQ,LOT`);
    }
    for (let z = 0; z < 4_000; z += 1) busyValidLines.push(`Z${z},Core,AAPL,0,USD,NASDAQ,SUMMARY`);
    const busyValidStarted = performance.now();
    const busyValidFile = parsePositionsFile(busyValidLines.join("\n"), NOW);
    expect(performance.now() - busyValidStarted).toBeLessThan(2_000);
    expect(busyValidFile.positions).toMatchObject([{ symbol: "AAPL", shares: 7_500 }]);
    expect(busyValidFile.ibkrZeroSummaries).toHaveLength(4_000);

    // Concentrated valid 1-summary + 20,000-lot single-scope export deduplicates evidence cleanly.
    const singleScopeLots = [header, "A,Core,AAPL,20000,USD,NASDAQ,SUMMARY"];
    for (let l = 0; l < 20_000; l += 1) singleScopeLots.push("A,Core,AAPL,1,USD,NASDAQ,LOT");
    const singleScopeStarted = performance.now();
    const singleScopeFile = parsePositionsFile(singleScopeLots.join("\n"), NOW);
    expect(performance.now() - singleScopeStarted).toBeLessThan(2_000);
    expect(singleScopeFile.positions).toMatchObject([{ symbol: "AAPL", shares: 20_000 }]);
    expect(singleScopeFile.positions[0]!.ibkrEvidence).toHaveLength(2);

    // Concentrated valid alias-only busy-symbol export: 5,000 distinct AcctAlias summaries + 5,000 distinct AcctAlias lots.
    const aliasHeader = "AcctAlias,Model,Symbol,Position,CurrencyPrimary,ListingExchange,LevelOfDetail";
    const aliasBusyLines = [aliasHeader];
    for (let i = 0; i < 5_000; i += 1) aliasBusyLines.push(`Main${i},Core,AAPL,3,USD,NASDAQ,SUMMARY`);
    for (let i = 0; i < 5_000; i += 1) aliasBusyLines.push(`Other${i},Core,AAPL,2,USD,NASDAQ,LOT`);
    const aliasBusyStarted = performance.now();
    const aliasBusyFile = parsePositionsFile(aliasBusyLines.join("\n"), NOW);
    expect(performance.now() - aliasBusyStarted).toBeLessThan(2_000);
    expect(aliasBusyFile.positions).toMatchObject([{ symbol: "AAPL", shares: 25_000 }]);
  });

  test("IBKR Activity Statement: only Open Positions, without rolled-up lots, trades or base-currency totals", () => {
    const file = fixture("ibkr-activity.csv");
    expect(file.layout).toBe("ibkr");
    expect(positions(file)).toEqual({ "0700:HKG": [25, 320, "HKD", null] });
    expect(skipped(file)).toEqual([["MSFT 17JAN25 400 C", "option"]]);
    expect(() => parsePositionsFile([
      "Statement,Header,Field Name,Field Value",
      "Trades,Header,DataDiscriminator,Asset Category,Currency,Symbol,Quantity,T. Price,Proceeds",
      "Trades,Data,Order,Stocks,USD,AAPL,2,220,-440",
    ].join("\n"), NOW)).toThrow(/activity history/);
  });

  test("IBKR Flex: native currency not base, signed shares, per-share or total basis, lots without a summary", () => {
    const file = fixture("ibkr-flex.csv");
    expect(file.layout).toBe("ibkr");
    expect(positions(file)).toEqual({ "D05:SGX": [20, 31.25, "SGD", null], MSFT: [-3, 420, "USD", null], AAPL: [1, 220, "USD", null] });
    expect(file.skipped.map(({ kind }) => kind)).toEqual(["option"]);
    expect(file.positions.map(({ lookupSymbol }) => lookupSymbol)).toEqual(["D05:SGX", "MSFT", "AAPL"]);
  });

  test("Futu/moomoo: HK codes merge after padding, SGX is explicit, and the US option stays out", () => {
    const file = fixture("moomoo.csv");
    expect(file.layout).toBe("moomoo");
    expect(positions(file)).toEqual({ "0700:HKG": [25, 320, "HKD", null], "D05:SGX": [40, 31, "SGD", null] });
    expect(skipped(file)).toEqual([["US.MSFT250117C00400000", "option"]]);
  });

  test("Tiger OpenAPI CLI: position quantity retains fractional shares; sellable shares are not the holding", () => {
    const file = fixture("tiger.csv");
    expect(file.layout).toBe("tiger");
    expect(positions(file)).toEqual({ AAPL: [2.5, 220, null, null], "0700:HKG": [400, 320, null, null] });
    expect(file.skipped).toEqual([]);
  });

  test("Longbridge statement: equity holdings use ledger quantity, not beginning quantity or change", () => {
    const file = fixture("longbridge.csv");
    expect(file.layout).toBe("longbridge");
    expect(positions(file)).toEqual({ "0700:HKG": [25, 312, "HKD", null], "D05:SGX": [15, 32, "SGD", null] });
    expect(skipped(file)).toEqual([["MSFT250117C00400000", "option"]]);
  });

  test("Webull OpenAPI CSV: option strategy rows can carry just an underlying symbol", () => {
    const file = fixture("webull.csv");
    expect(file.layout).toBe("webull");
    expect(positions(file)).toEqual({ AAPL: [2.5, 227, "USD", null] });
    expect(skipped(file)).toEqual([["MSFT", "option"]]);
  });

  test("Saxo: take opening price in instrument currency, not gains or exposure in account currency", () => {
    const file = fixture("saxo.csv");
    expect(file.layout).toBe("saxo");
    expect(positions(file)).toEqual({ "D05:SGX": [10, 33.5, "SGD", null], "0700:HKG": [20, 320, "HKD", null], "AAPL:XNAS": [2, null, "USD", null] });
    expect(skipped(file)).toEqual([["Synthetic call", "option"]]);
  });

  test("Bank of East Asia: settled securities only, never pending buys, and no cost from the reference valuation", () => {
    const file = fixture("bea.csv");
    expect(file.layout).toBe("bea");
    expect(positions(file)).toEqual({ "0700:HKG": [25, null, "HKD", null] });
    expect(skipped(file)).toEqual([["Synthetic bond", "bond or CD"]]);
  });

  test("Saxo Portfolio Report: a recognised Holdings worksheet takes precedence over the first sheet", () => {
    const sheet = (rows: string[][]) => strToU8(`<worksheet><sheetData>${rows.map((row) => `<row>${row.map((cell) => `<c t="inlineStr"><is><t>${cell}</t></is></c>`).join("")}</row>`).join("")}</sheetData></worksheet>`);
    const workbook = (holdingHeader: string[]) => zipSync({
      "xl/workbook.xml": strToU8('<workbook><sheets><sheet name="Summary" r:id="rId1"/><sheet name="Holdings" r:id="rId2"/></sheets></workbook>'),
      "xl/_rels/workbook.xml.rels": strToU8('<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>'),
      "xl/worksheets/sheet1.xml": sheet([["Symbol", "Quantity"], ["AAPL", "10"]]),
      "xl/worksheets/sheet2.xml": sheet([holdingHeader, ["0700:XHKG", "20", "HKD", "320"]]),
    });
    expect(positions(parsePositionsBytes(workbook(["Symbol", "Amount", "Instrument Currency", "Opening Price"]), NOW)))
      .toEqual({ "0700:HKG": [20, 320, "HKD", null] });
    expect(positions(parsePositionsBytes(workbook(["Symbol", "Quantity", "Currency", "Cost"]), NOW)))
      .toEqual({ AAPL: [10, null, null, null] });
  });

  test("Robinhood activity never reads as holdings", () => {
    expect(() => fixture("robinhood-activity.csv")).toThrow(/Robinhood export lists activity, not holdings/);
  });

  test("an unrecognised layout keeps using the generic columns and ignores the rest", () => {
    const file = parsePositionsFile("Symbol,Quantity,Currency,Cost Price,option_strategy,Notes\nAAPL,2,USD,225,SINGLE,test\n", NOW);
    expect(file.layout).toBe("generic");
    expect(positions(file)).toEqual({ AAPL: [2, null, "USD", null] });
    expect(file.skipped).toEqual([]);
  });

  test("Fidelity: two accounts of one symbol add up; core money market, an option, a T-bill and pending activity are skipped", () => {
    const file = fixture("fidelity.csv");
    expect(file.layout).toBe("fidelity");
    expect(positions(file)).toEqual({
      // 25 @ 150 + 10 @ 180: the cost is by shares.
      AAPL: [35, 158.571428571429, "USD", null],
      VTI: [40.512, 224.63, "USD", null],
      FXAIX: [12.345, 162.01, "USD", null],
    });
    expect(file.positions[0]!.lines).toEqual([3, 8]);
    expect(skipped(file)).toEqual([
      ["SPAXX**", SKIP_REASONS.cash],
      ["-AAPL250620C240", SKIP_REASONS.option],
      ["912797LB1", SKIP_REASONS.bond],
      ["Pending Activity", SKIP_REASONS.pending],
    ]);
  });

  test("Schwab: the title line above the header, a total cost per share, Incomplete cost, an option, a Treasury note and the cash line", () => {
    const file = fixture("schwab.csv");
    expect(file.layout).toBe("schwab");
    expect(positions(file)).toEqual({
      MSFT: [12, 300, "USD", null],
      "BRK.B": [5, 350, "USD", null],
      SCHD: [100, 25, "USD", null],
      SWPPX: [50.123, null, "USD", null],
    });
    expect(skipped(file)).toEqual([
      ["AAPL 01/17/2025 230.00 C", SKIP_REASONS.option],
      ["91282CJL6", SKIP_REASONS.bond],
      ["Cash & Cash Investments", SKIP_REASONS.cash],
    ]);
  });

  test("Schwab all accounts: each account's header starts a section, and their rows of one symbol add up", () => {
    const file = fixture("schwab-all-accounts.csv");
    expect(file.layout).toBe("schwab");
    expect(positions(file)).toEqual({
      AMD: [10, 118, "USD", null],
      KR: [15.5536, 45.0056578541302, "USD", null],
    });
    expect(skipped(file)).toEqual([["Cash & Cash Investments", SKIP_REASONS.cash]]);
  });

  test("Vanguard: no cost, the settlement fund is cash, the trades below are not holdings, a plan fund has no ticker", () => {
    const file = fixture("vanguard.csv");
    expect(file.layout).toBe("vanguard");
    expect(positions(file)).toEqual({
      VTI: [30, null, "USD", null],
      VXUS: [80, null, "USD", null],
      VFIAX: [10.5, null, "USD", null],
    });
    expect(skipped(file)).toEqual([
      ["VMFXX", SKIP_REASONS.cash],
      ["Vanguard Target Retirement 2050 Trust", SKIP_REASONS.noTicker],
    ]);
  });

  test("E*TRADE: the account summary and filters above the table are not rows; price paid is the cost", () => {
    const file = fixture("etrade.csv");
    expect(file.layout).toBe("etrade");
    expect(positions(file)).toEqual({
      NVDA: [20, 48.25, "USD", null],
      QQQ: [10, 410, "USD", null],
    });
    expect(skipped(file)).toEqual([
      ["NVDA Jan 16 '26 $150 Call", SKIP_REASONS.option],
      ["CASH", SKIP_REASONS.cash],
    ]);
  });

  test("Merrill: the cost is the value less the unrealized gain; a note without a ticker and the bank deposit are skipped", () => {
    const file = fixture("merrill.csv");
    expect(file.layout).toBe("merrill");
    expect(positions(file)).toEqual({
      KO: [60, 50, "USD", null],
      JNJ: [15, 160, "USD", null],
    });
    expect(skipped(file)).toEqual([
      ["US TREASURY NOTE 1.375% 10/15/2026", SKIP_REASONS.bond],
      ["ML BANK DEPOSIT PROGRAM", SKIP_REASONS.cash],
    ]);
  });

  test("a table of its own: cost per share, the purchase date (ISO or month first) and the currency", () => {
    const file = fixture("generic.csv");
    expect(file.layout).toBe("generic");
    expect(positions(file)).toEqual({
      "ASML.AS": [4, 612.5, "EUR", "2023-05-10"],
      SHOP: [10, 55, "USD", "2022-03-15"],
      "7203.T": [100, 2150, "JPY", "2021-11-01"],
    });
    expect(skipped(file)).toEqual([["CASH", SKIP_REASONS.cash]]);
  });

  test("DEGIRO portfolio, Dutch and English: the ISIN in Symbol/ISIN, Amount is the share count, the local value's currency is the listing's", () => {
    const dutch = fixture("degiro-nl.csv");
    expect(dutch.layout).toBe("degiro");
    // DEGIRO's portfolio export has no cost column.
    expect(positions(dutch)).toEqual({
      IE00B4L5Y983: [12, null, null, null],
      US0378331005: [3, null, null, null],
      NL0010273215: [2, null, null, null],
    });
    expect(listings(dutch).US0378331005).toEqual(["US0378331005", null, null, "USD", null]);
    expect(skipped(dutch)).toEqual([
      ["CASH & CASH FUND & FTX CASH (EUR)", SKIP_REASONS.cash],
      ["ROYAL DUTCH SHELL CLAIM", SKIP_REASONS.noTicker],
    ]);

    const english = fixture("degiro-en.csv");
    expect(english.layout).toBe("degiro");
    expect(positions(english)).toEqual({ IE00B3RBWM25: [40, null, null, null], US5949181045: [1.5, null, null, null] });
    expect(listings(english).IE00B3RBWM25![3]).toBe("EUR");
  });

  test("BoursoBank: camelCase columns, a decimal comma, a no-break space grouping thousands; its older French columns read as a table of its own", () => {
    const file = fixture("boursobank.csv");
    expect(file.layout).toBe("boursobank");
    expect(positions(file)).toEqual({
      FR0000120271: [40, 52.315, null, null],
      FR0000120073: [6, 148.1, null, null],
      LU1681043599: [3, 478.9, null, null],
    });
    expect(file.positions[0]!.description).toBe("TOTALENERGIES");

    const french = fixture("boursobank-fr.csv");
    expect(positions(french)).toEqual({ FR0000120271: [40, 52.315, null, null], FR0000121014: [1, 702, null, null] });
  });

  test("comdirect: a title above the header, Windows-1252, shares with a decimal point beside prices with a comma, the cost's currency in its name", () => {
    const file = fixture("comdirect.csv");
    expect(file.layout).toBe("comdirect");
    expect(positions(file)).toEqual({
      IE00B4L5Y983: [2.5, 81.2, "EUR", "2021-03-15"],
      DE0007164600: [10, 118.45, "EUR", "2020-11-02"],
      DE0008404005: [12, 201.07, "EUR", null],
    });
    expect(listings(file)).toMatchObject({
      IE00B4L5Y983: ["IE00B4L5Y983", "A0RPWH", "Xetra", "EUR", null],
      DE0007164600: ["DE0007164600", "716460", "Tradegate", "EUR", null],
    });
    // The sum under the table is not a row.
    expect(file.skipped).toEqual([]);
  });

  test("Consorsbank: lines above the header, Einstandskurs inkl. NK, a bond by its Gattung, the sum line", () => {
    const file = fixture("consorsbank.csv");
    expect(file.layout).toBe("consorsbank");
    // Its one Währung column, after the price, is the cost's currency too.
    expect(positions(file)).toEqual({
      DE0007236101: [15, 142.8, "EUR", null],
      LU0274208692: [30, 88.1, "EUR", null],
    });
    expect(listings(file).LU0274208692).toEqual(["LU0274208692", "DBX1MW", "Tradegate", "EUR", null]);
    expect(skipped(file)).toEqual([["DE0001102614", SKIP_REASONS.bond]]);
  });

  test("ING depot valuation: a currency after each amount, a bond counted in Nominale, the summary line", () => {
    const file = fixture("ing.csv");
    expect(file.layout).toBe("ing");
    expect(positions(file)).toEqual({
      IE00B4L5Y983: [45, 80.1, "EUR", null],
      US0378331005: [8, 155.25, "EUR", null],
    });
    expect(listings(file).US0378331005).toEqual(["US0378331005", null, "Tradegate", "EUR", null]);
    expect(skipped(file)).toEqual([["DE0001102614", SKIP_REASONS.bond]]);
  });
});

describe("European headers and numbers", () => {
  test("headers in French, German, Italian, Spanish and Dutch, any case, with or without accents", () => {
    const read = (text: string) => {
      const file = parsePositionsFile(text, NOW);
      return file.positions.map((position) => [position.symbol, position.shares, position.avgCost, position.currency, position.exchange]);
    };
    expect(read("Libellé;Code ISIN;Quantité;Prix de revient unitaire;Devise;Place de cotation\nAIRBUS;NL0000235190;10;1 234,56;EUR;Euronext Paris\n"))
      .toEqual([["NL0000235190", 10, 1234.56, "EUR", "Euronext Paris"]]);
    expect(read("Valeur;Symbole;Qte;PRU\nAir Liquide;AI.PA;5;150,1\n")).toEqual([["AI.PA", 5, 150.1, null, null]]);
    expect(read("WERTPAPIERNAME;ISIN;ANZAHL;EINSTANDSKURS;WAEHRUNG\nSAP SE;DE0007164600;7;118,40;EUR\n"))
      .toEqual([["DE0007164600", 7, 118.4, "EUR", null]]);
    expect(read("Titolo;ISIN;Quantità;Prezzo medio di carico;Divisa;Mercato\nENEL;IT0003128367;1.000;6,123;EUR;Borsa Italiana\n"))
      .toEqual([["IT0003128367", 1000, 6.123, "EUR", "Borsa Italiana"]]);
    // Nombre is the name in Spanish and the count in French: a Spanish table counts with Cantidad.
    expect(read("Nombre;ISIN;Cantidad;Precio medio;Divisa;Mercado\nIBERDROLA;ES0144580Y14;150;11,20;EUR;Mercado Continuo\n"))
      .toEqual([["ES0144580Y14", 150, 11.2, "EUR", "Mercado Continuo"]]);
    expect(read("Libellé;ISIN;Nombre;PRU\nTOTALENERGIES;FR0000120271;12;48,30\n")).toEqual([["FR0000120271", 12, 48.3, null, null]]);
    expect(read("Naam;ISIN;Aantal;Gem. aankoopkoers;Valuta;Beurs\nASML;NL0010273215;3;612,40;EUR;Euronext Amsterdam\n"))
      .toEqual([["NL0010273215", 3, 612.4, "EUR", "Euronext Amsterdam"]]);
  });

  test("numbers: 1.234,56, 1 234,56, 1'234.50, a currency's code beside the amount, and a column whose numbers say which mark it uses", () => {
    const read = (text: string) => positions(parsePositionsFile(text, NOW));
    // A decimal-comma file: 1.234 shares are twelve hundred, as its costs say.
    expect(read("Symbol;Quantity;Avg Cost\nSAP;1.234;1.234,56\nALV;2;201,07\n")).toEqual({ SAP: [1234, 1234.56, null, null], ALV: [2, 201.07, null, null] });
    // French grouping with a no-break and a narrow no-break space, and a euro sign after.
    expect(read("Symbole;Quantité;PRU\nMC.PA;1\u00a0200;1\u202f234,50 €\n")).toEqual({ "MC.PA": [1200, 1234.5, null, null] });
    expect(read("Symbol,Quantity,Avg Cost\nNESN.SW,1'234,1'234.50\n")).toEqual({ "NESN.SW": [1234, 1234.5, null, null] });
    expect(read("Symbol,Quantity,Avg Cost,Currency\nAAPL,2,USD 189.50,USD\n")).toEqual({ AAPL: [2, 189.5, "USD", null] });
    // Dashed and dotted dates are day first, two-digit years this century.
    expect(read("Symbol;Quantity;Kaufdatum\nSAP;1;15-03-2021\nALV;1;02.11.20\n")).toEqual({ SAP: [1, null, null, "2021-03-15"], ALV: [1, null, null, "2020-11-02"] });
  });

  test("an ISIN reads by its check digit; a WKN alone is not looked up", () => {
    expect(readIsin("us0378331005")).toBe("US0378331005");
    expect(readIsin("US 0378 3310 05")).toBe("US0378331005");
    expect(readIsin("US0378331006")).toBeNull();
    expect(readIsin("AAPL")).toBeNull();
    const file = parsePositionsFile("Bezeichnung;WKN;Stück\nSAP SE;716460;10\nAllianz SE;840400;2\n", NOW);
    expect(file.positions).toEqual([]);
    expect(skipped(file)).toEqual([["SAP SE", SKIP_REASONS.wknOnly], ["Allianz SE", SKIP_REASONS.wknOnly]]);
    // A ticker cell holding an ISIN is the ISIN; a ticker beside one tells its listings apart.
    const named = parsePositionsFile("Ticker,ISIN,Quantity,Exchange\nIWDA,IE00B4L5Y983,4,AMS\n", NOW);
    expect(listings(named)).toEqual({ IWDA: ["IE00B4L5Y983", null, "AMS", null, "IWDA"] });
    expect(named.positions[0]!.lookupSymbol).toBe("IE00B4L5Y983");
  });

  test("rows of one ISIN on different or unspecified listings stay apart, while matching rows add up", () => {
    const file = parsePositionsFile([
      "Ticker;ISIN;Quantity;Exchange;Currency",
      "IWDA;IE00B4L5Y983;10;AMS;EUR",
      "EUNL;IE00B4L5Y983;5;XETRA;EUR",
      ";IE00B4L5Y983;2;;EUR",
      "SAP;DE0007164600;3;Xetra;EUR",
      "SAP;DE0007164600;4;XETRA;EUR",
    ].join("\n"), NOW);
    expect(file.positions.map((position) => [position.lookupSymbol, position.symbol, position.shares, position.exchange, position.lines])).toEqual([
      ["IE00B4L5Y983@IWDA/AMS/EUR", "IWDA", 10, "AMS", [2]],
      ["IE00B4L5Y983@EUNL/XETRA/EUR", "EUNL", 5, "XETRA", [3]],
      ["IE00B4L5Y983@EUR", "IE00B4L5Y983", 2, null, [4]],
      // Xetra and XETRA are one venue.
      ["DE0007164600", "SAP", 7, "Xetra", [5, 6]],
    ]);
    // A symbol on two venues is two positions too. Keys have no spaces, so --listing can name each: a venue's
    // own spaces become dashes, and two that would read alike take their line.
    const shell = parsePositionsFile("Symbol,Quantity,Exchange\nSHEL,10,Euronext Amsterdam\nSHEL,4,LSE\nSHEL,2,London Stock Exchange\n", NOW);
    expect(shell.positions.map((position) => [position.lookupSymbol, position.ticker, position.shares])).toEqual([
      ["SHEL@SHEL/EURONEXT-AMSTERDAM", "SHEL", 10],
      ["SHEL@SHEL/LSE", "SHEL", 4],
      ["SHEL@SHEL/LONDON-STOCK-EXCHANGE", "SHEL", 2],
    ]);
    const currencies = parsePositionsFile("ISIN;Quantity;Currency\nIE00B4L5Y983;10;GBP\nIE00B4L5Y983;5;EUR\nIE00B4L5Y983;1;CHF\n", NOW);
    expect(currencies.positions.map((position) => position.lookupSymbol)).toEqual(["IE00B4L5Y983@GBP", "IE00B4L5Y983@EUR", "IE00B4L5Y983@CHF"]);
  });

  test("explicit cost and trading currency headers keep their roles across column orders", () => {
    for (const [columns, values] of [
      ["Price,Price Currency,Avg Cost,Cost Currency", "342,HKD,265,CNY"],
      ["Cost Currency,Price Currency,Avg Cost", "CNY,HKD,265"],
      ["Exchange,Price Currency,Cost Currency,Avg Cost", "HKEX,HKD,CNY,265"],
      ["Position Currency,Trading Currency,Avg Cost", "CNY,HKD,265"],
      ["Avg Cost,Instrument Currency,Cost Currency", "265,HKD,CNY"],
      ["Avg Cost,Cost Currency,Price,Currency", "265,CNY,342,HKD"],
    ]) {
      const file = parsePositionsFile("Symbol,Shares," + columns + "\n0700,8," + values + "\n", NOW);
      expect(file.positions[0]).toMatchObject({ listingCurrency: "HKD", currency: "CNY", avgCost: 265 });
    }
    const costOnly = parsePositionsFile("Symbol,Shares,Cost Currency,Avg Cost\n0700,8,CNY,265\n", NOW);
    expect(costOnly.positions[0]).toMatchObject({ listingCurrency: null, currency: "CNY" });
  });

  test("a single plain currency supplies the unit the named column leaves open in either order", () => {
    for (const plain of ["Currency", "CCY"]) {
      for (const [cost, listing] of [[plain, "Trading Currency"], ["Cost Currency", plain]] as const) {
        for (const [columns, values] of [
          [cost + "," + listing, "USD,HKD"],
          [listing + "," + cost, "HKD,USD"],
        ] as const) {
          const file = parsePositionsFile("Symbol,Shares,Avg Cost," + columns + "\n0700,4,100," + values, NOW);
          expect(file.positions[0]).toMatchObject({ avgCost: 100, currency: "USD", listingCurrency: "HKD" });
        }
      }
    }
  });

  test("plain currency fallback respects Flex's primary currency and generic positional columns", () => {
    const flex = parsePositionsFile("Symbol,Position,CurrencyPrimary,Currency,Trading Currency\n0700,4,USD,EUR,HKD", NOW);
    expect(flex.layout).toBe("ibkr");
    expect(flex.positions[0]).toMatchObject({ currency: "USD", listingCurrency: "HKD" });
    const generic = parsePositionsFile("Symbol,Shares,Price,Currency,Avg Cost,CCY\n0700,4,120,HKD,100,USD", NOW);
    expect(generic.positions[0]).toMatchObject({ currency: "USD", listingCurrency: "HKD" });
  });

  test("a Currency column after the price or the value is the cost's currency too, and dates the file", () => {
    const read = (text: string) => positions(parsePositionsFile(text, NOW));
    expect(read("Symbol,Quantity,Price,Currency,Avg Cost\nVOD.L,100,72.5,GBp,68.2\n")).toEqual({ "VOD.L": [100, 68.2, "GBp", null] });
    expect(read("Symbol,Quantity,Market Value,Currency,Cost per share,Purchase Date\nSAP,10,2000,EUR,118,04/03/2024\n"))
      .toEqual({ SAP: [10, 118, "EUR", "2024-03-04"] });
    // A Currency after the cost stays the cost's, whatever follows the price.
    expect(read("Symbol,Quantity,Avg Cost,Currency,Price,Price Currency\nAPC,2,155,EUR,201,USD\n")).toEqual({ APC: [2, 155, "EUR", null] });
  });

  test("a security named Total is a holding when it has an ISIN, and skipped by its reason with only a WKN; the total row is neither", () => {
    const file = parsePositionsFile("Libellé;Code ISIN;Quantité;PRU\nTOTAL SE;FR0000120271;10;50\nTotal;;;500\n", NOW);
    expect(positions(file)).toEqual({ FR0000120271: [10, 50, null, null] });
    expect(file.skipped).toEqual([]);
    const wkn = parsePositionsFile("Bezeichnung;WKN;Stück\nTOTAL SE;850727;10\nSumme;;10\n", NOW);
    expect(skipped(wkn)).toEqual([["TOTAL SE", SKIP_REASONS.wknOnly]]);
  });

  test("one filled cell is a holding without a count when it reads as an identifier, whatever its column; footers and totals are not", () => {
    const skipped = (text: string) => parsePositionsFile(text, NOW).skipped.map((row) => [row.line, row.kind, row.symbol ?? row.cusip ?? row.wkn]);
    const lone = (header: string, ...rows: string[]) => skipped([header, ...rows].join("\n"));
    expect(lone("ISIN,Shares", "US0378331005,--", "US03783310 05,")).toEqual([[2, "noShares", "US0378331005"], [3, "noShares", "US0378331005"]]);
    expect(lone("Name,Symbol/ISIN,Amount", ",US0378331005,-")).toEqual([[2, "noShares", "US0378331005"]]);
    expect(lone("Symbol,Shares", "0700,--", "7203.T,", "7203.T,--", "5:HKG,", "SAP:XETRA,", "brk.b,--", "285A,--").map(([, kind, symbol]) => [kind, symbol]))
      .toEqual(["0700", "7203.T", "7203.T", "0005:HKG", "SAP:XETRA", "BRK.B", "285A"].map((symbol) => ["noShares", symbol]));
    expect(lone("Name,CUSIP,WKN,Shares", ",037833100,,--", ",037833100,,", ",,865985,--", ",,A0RPWH,"))
      .toEqual([[2, "noShares", "037833100"], [3, "noShares", "037833100"], [4, "noShares", "865985"], [5, "noShares", "A0RPWH"]]);
    // A number alone is as likely a year, a page or an account.
    expect(lone("Symbol,CUSIP,WKN,Shares", "2025,,,", "0700,,,", "10:30,,,", ",123456789,,", ",,865985,", "MSFT,,,3")).toEqual([]);
    // A security named Total has a CUSIP. A total line has none.
    expect(lone("Name,CUSIP,WKN,Shares", "TOTAL SE ADR,89151E109,,4", "Total,,,4")).toEqual([[2, "noTicker", "89151E109"]]);
    expect(lone("Symbol,ISIN,Shares", "MSFT,,--", "Total,,", "Summe,--,--", "Positions Total,,", "Figures are delayed.,,", "brk.b,,", "401K,,", "Notes,--,--", "12,,", "2025-01-31,,"))
      .toEqual([[2, "noShares", "MSFT"]]);
    // A character off, it cannot be looked up, but it was a security.
    expect(lone("Name,ISIN,Shares", "Apple,US0378331006,5", "Fund,N/A,5", "Fund,PLAN 12,5").map(([, kind]) => kind)).toEqual(["badIsin", "noTicker", "noTicker"]);
  });

  test("a CUSIP reads with spaces, and with the leading zeros a spreadsheet dropped only when its check digit holds", () => {
    expect(["037833100", "037833 10 0", "37833100", "1055102", "02079K305"].map(readCusip))
      .toEqual(["037833100", "037833100", "037833100", "001055102", "02079K305"]);
    expect(["", "--", "N/A", "000000000", "37833101", "SEE NOTES", "US0378331005"].map(readCusip)).toEqual(Array(7).fill(null));
  });

  test("a bare Quote column is a price, never the share count; Italian fund units read by their own names", () => {
    expect(() => parsePositionsFile("Symbol,Quote,Market Value\nAAPL,190.50,1905\n", NOW)).toThrow(/No positions table found/);
    expect(positions(parsePositionsFile("Symbol,Quote,Shares\nAAPL,190.50,10\n", NOW))).toEqual({ AAPL: [10, null, null, null] });
    expect(positions(parsePositionsFile("Titolo;ISIN;Numero quote;Prezzo medio\nFondo;LU1681043599;12,5;478,9\n", NOW)))
      .toEqual({ LU1681043599: [12.5, 478.9, null, null] });
  });

  test("a Reference or Order ID column does not make a positions table an activity history; beside a time of day it does", () => {
    expect(positions(parsePositionsFile("Symbol,Quantity,Avg Cost,Reference,Order ID\nAAPL,10,150,ABC123,9001\n", NOW)))
      .toEqual({ AAPL: [10, 150, null, null] });
    expect(() => parsePositionsFile("Date,Time,Product,ISIN,Quantity,Price,Order ID\n2026-01-05,10:00,APPLE INC,US0378331005,2,190.10,abc\n", NOW))
      .toThrow(/activity history/);
  });

  test("the transaction exports of brokers with no positions export are refused saying so", () => {
    expect(() => parsePositionsFile("datetime,date,category,type,asset_class,name,symbol,shares,price,amount,fee,tax,currency,transaction_id\n2026-01-05T10:00:00Z,2026-01-05,TRADING,BUY,STOCK,Apple,US0378331005,2,190.1,-380.2,1,0,EUR,abc\n", NOW))
      .toThrow(/Trade Republic's transaction export/);
    expect(() => parsePositionsFile("date;time;status;reference;description;assetType;type;isin;shares;price;amount;fee;tax;currency\n2026-01-05;10:00:00;Executed;REF1;Apple;Security;Buy;US0378331005;2;190,10;-380,20;0,99;0;EUR\n", NOW))
      .toThrow(/Scalable Capital's transaction export/);
    expect(() => parsePositionsFile("Date,Ticker,Type,Quantity,Price per share,Total Amount,Currency,FX Rate\n2026-01-05T10:00:00Z,AAPL,BUY - MARKET,2,USD 190.10,USD 380.20,USD,1.08\n2026-01-06T10:00:00Z,,CASH TOP-UP,,,USD 500,USD,1.08\n", NOW))
      .toThrow(/Revolut's transaction export/);
    expect(() => parsePositionsFile("Datum,Tijd,Product,ISIN,Beurs,Uitvoeringsplaats,Aantal,Koers,,Lokale waarde,,Waarde,,Wisselkoers,Transactiekosten en/of kosten van derden,,Totaal,,Order ID\n05-01-2026,10:00,APPLE INC,US0378331005,NDQ,XNAS,2,190.10,USD,-380.20,USD,-352.04,EUR,1.08,-1.00,EUR,-353.04,EUR,abc\n", NOW))
      .toThrow(/export Portfolio instead/);
  });

  test("an Excel workbook's first sheet: shared and inline text, a number Excel wrote with an exponent, a date by its cell's format", () => {
    const sheet = [
      "<worksheet><sheetData>",
      "<row r=\"1\"><c r=\"A1\" t=\"s\"><v>0</v></c><c r=\"B1\" t=\"s\"><v>1</v></c><c r=\"C1\" t=\"s\"><v>2</v></c><c r=\"D1\" t=\"s\"><v>3</v></c><c r=\"E1\" t=\"s\"><v>4</v></c><c r=\"F1\" t=\"s\"><v>5</v></c></row>",
      "<row r=\"3\"><c r=\"A3\" t=\"inlineStr\"><is><t>Apple Inc.</t></is></c><c r=\"B3\" t=\"s\"><v>6</v></c><c r=\"C3\"><v>1.5E1</v></c><c r=\"D3\"><v>155.25</v></c><c r=\"E3\" t=\"s\"><v>7</v></c><c r=\"F3\" s=\"1\"><v>45000</v></c></row>",
      "</sheetData></worksheet>",
    ].join("");
    const strings = ["Instrument", "ISIN", "Quantity", "Open price", "Currency", "Open date", "US0378331005", "USD"];
    // A phonetic reading (<rPh>, as Excel keeps beside Japanese text) is not the string's text.
    const sharedStrings = strings.map((text) => text === "Quantity"
      ? "<si><r><t>Quan</t></r><r><t>tity</t></r><rPh sb=\"0\" eb=\"2\"><t>kwonteti</t></rPh><phoneticPr fontId=\"1\"/></si>"
      : `<si><t>${text}</t></si>`);
    const workbook = zipSync({
      "xl/workbook.xml": strToU8("<workbook><sheets><sheet name=\"Positions\" sheetId=\"1\" r:id=\"rId1\"/></sheets></workbook>"),
      "xl/_rels/workbook.xml.rels": strToU8("<Relationships><Relationship Id=\"rId1\" Target=\"worksheets/sheet1.xml\"/></Relationships>"),
      "xl/sharedStrings.xml": strToU8(`<sst>${sharedStrings.join("")}</sst>`),
      "xl/styles.xml": strToU8("<styleSheet><cellXfs count=\"2\"><xf numFmtId=\"0\"/><xf numFmtId=\"14\"/></cellXfs></styleSheet>"),
      "xl/worksheets/sheet1.xml": strToU8(sheet),
    });
    const file = parsePositionsBytes(workbook, NOW);
    expect(positions(file)).toEqual({ US0378331005: [15, 155.25, "USD", "2023-03-15"] });
    expect(file.positions[0]!.lines).toEqual([3]);

    // An empty row written <row/> takes nothing after it.
    const emptyRow = zipSync({
      "xl/sharedStrings.xml": strToU8(`<sst>${strings.map((text) => `<si><t>${text}</t></si>`).join("")}</sst>`),
      "xl/worksheets/sheet1.xml": strToU8(sheet.replace("<row r=\"3\">", "<row r=\"2\"/><row r=\"3\">")),
    });
    // (No styles part here, so the date cell is a plain number and no purchase date.)
    expect(positions(parsePositionsBytes(emptyRow, NOW))).toEqual({ US0378331005: [15, 155.25, "USD", null] });
    expect(() => parsePositionsBytes(zipSync({ "readme.txt": strToU8("not a workbook") }), NOW)).toThrow(/Could not read the workbook/);
  });

  test("a workbook of unclosed tags is read in time", () => {
    const unclosed = (text: string) => strToU8(text.repeat(150_000));
    const workbook = zipSync({
      "xl/sharedStrings.xml": unclosed("<si><t>x"),
      "xl/styles.xml": unclosed("<numFmt numFmtId=\"164\" <cellXfs><xf "),
      "xl/worksheets/sheet1.xml": unclosed("<row r=\"1\"><c r=\"A1\" t=\"s\"><v>0</v>"),
    });
    const started = performance.now();
    expect(() => parsePositionsBytes(workbook, NOW)).toThrow(PositionsFileError);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe("files", () => {
  test("a semicolon file with decimal commas, a total cost, a short, lots of one symbol and a date after today", () => {
    const file = parsePositionsFile([
      "Symbol;Quantity;Cost;Date acquired",
      "SAP;10;1.250,50;15.03.2021",
      "SAP;5;700,00;01.02.2020",
      "TSLA;-3;750,00;",
      "OR;2;800,00;01.03.2026",
    ].join("\n"), NOW);
    expect(positions(file)).toEqual({
      // 1,950.50 over 15 shares, dated by the earlier lot.
      SAP: [15, 130.033333333333, null, "2020-02-01"],
      TSLA: [-3, 250, null, null],
      // A purchase date after today is not one.
      OR: [2, 400, null, null],
    });
  });

  test("a tab file of US numbers keeps its thousands; only a number no decimal point could mean makes a file decimal-comma", () => {
    // 1,500 is fifteen hundred and 1,200.50 a cost, as a US export writes them; a slashed date is month first.
    expect(positions(parsePositionsFile("Symbol\tQuantity\tCost Basis\tDate Acquired\nAAPL\t1,500\t\"1,200.50\"\t04/03/2024\nMSFT\t2\t600\t\n", NOW))).toEqual({
      AAPL: [1500, 0.800333333333333, null, "2024-04-03"],
      MSFT: [2, 300, null, null],
    });
    // 12,5 makes 1,500 a decimal comma too, and such a file writes the day first.
    expect(positions(parsePositionsFile("Symbol;Quantity;Avg Cost;Date Acquired\nSAP;1,500;12,5;04/03/2024\n", NOW))).toEqual({
      SAP: [1.5, 12.5, null, "2024-03-04"],
    });
    // A table in pounds writes the day first; one date past the 12th settles the rest, in either order.
    expect(positions(parsePositionsFile("Symbol,Quantity,Currency,Purchase Date\nVOD.L,100,GBP,04/03/2024\nBP.L,10,GBP,\n", NOW))["VOD.L"]![3]).toBe("2024-03-04");
    expect(positions(parsePositionsFile("Symbol,Quantity,Currency,Purchase Date\nVOD.L,100,GBP,04/03/2024\nBP.L,10,GBP,01/25/2024\n", NOW))["VOD.L"]![3]).toBe("2024-04-03");
  });

  test("each role takes its most specific column wherever it stands: Trade Date over Date, Average Cost over Cost", () => {
    const file = parsePositionsFile("Date,Symbol,Cost,Quantity,Trade Date,Average Cost\n01/31/2025,AAPL,1500,10,03/01/2024,140\n", NOW);
    expect(positions(file)).toEqual({ AAPL: [10, 140, null, "2024-03-01"] });
  });

  test("an activity or trade history and a file with no positions table say so", () => {
    expect(() => parsePositionsFile("Run Date,Action,Symbol,Description,Quantity,Price,Amount\n01/02/2025,YOU BOUGHT,AAPL,APPLE INC,5,190,-950\n", NOW))
      .toThrow(/activity history/);
    // Buys and sells are not holdings, even under a plain Type column.
    expect(() => parsePositionsFile("Date,Type,Symbol,Quantity,Price\n2024-01-02,Buy,AAPL,10,190\n2024-02-02,Sell,AAPL,4,200\n", NOW))
      .toThrow(/activity history/);
    expect(() => parsePositionsFile("Date,Side,Symbol,Quantity,Price\n2024-01-02,B,AAPL,10,190\n", NOW)).toThrow(/activity history/);
    expect(() => parsePositionsFile("Name,Weight\nApple,50%\n", NOW)).toThrow(PositionsFileError);
  });

  test("a UTF-16 file reads by its byte order mark, and a file not in UTF-8 as Windows-1252", () => {
    const text = "Symbol\tQuantity\tDescription\nAIR.PA\t3\tAirbus Société\n";
    const utf16 = new Uint8Array([0xff, 0xfe, ...[...text].flatMap((char) => [char.charCodeAt(0) & 0xff, char.charCodeAt(0) >> 8])]);
    expect(decodePositionsFile(utf16)).toBe(text);
    expect(decodePositionsFile(new Uint8Array([...Buffer.from("Name,Société\n", "latin1")]))).toBe("Name,Société\n");
    expect(positions(parsePositionsFile(decodePositionsFile(utf16), NOW))).toEqual({ "AIR.PA": [3, null, null, null] });
  });

  test("a cell of any length is read in time, and a file of more positions than an import takes is refused", () => {
    const long = (fill: string) => `"${fill.repeat(100_000)}x"`;
    const started = performance.now();
    const file = parsePositionsFile(`Symbol,Quantity,Avg Cost,Date Acquired\nAAPL,${long("1")},${long("(")},2024-01-01${" ".repeat(100_000)}1\n${long("*")},1,1,\n`, NOW);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(file.skipped.map((row) => [row.label.length <= 60, row.reason])).toEqual([[true, SKIP_REASONS.noShares], [true, SKIP_REASONS.notSymbol]]);

    const rows = Array.from({ length: MAX_IMPORT_POSITIONS + 1 }, (_, index) => `S${index},1`);
    expect(() => parsePositionsFile(`Symbol,Quantity\n${rows.join("\n")}\n`, NOW)).toThrow(/at most 1,000/);
  });

  test("invalid rows are skipped and currency conflicts retain their listing for lookup", () => {
    const file = parsePositionsFile("Symbol,Shares,Avg Cost,Currency\nSee note 1,3,10,USD\nAMZN,,180,USD\nNESN,10,90,CHF\nNESN,5,95,EUR\n", NOW);
    expect(skipped(file)).toEqual([["See note 1", SKIP_REASONS.notSymbol], ["AMZN", SKIP_REASONS.noShares]]);
    expect(file.positions).toMatchObject([{
      symbol: "NESN", currency: null, avgCost: null,
      conflict: [4, 5].map((line) => ({ line, kind: "currencies", reason: `${SKIP_REASONS.currencies} (CHF, EUR)` })),
    }]);
  });
});
