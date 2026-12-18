import { describe, expect, test } from "bun:test";
import { strToU8, zipSync } from "fflate";
import { readFileSync } from "fs";
import { join } from "path";
import {
  decodePositionsFile,
  MAX_IMPORT_POSITIONS,
  parsePositionsBytes,
  parsePositionsFile,
  PositionsFileError,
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

  test("only a usable Flex summary of the same listing suppresses lots in its section", () => {
    const header = "ClientAccountID,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail";
    const lot = "A,SAP,DE0007164600,3,EUR,TRADEGATE,LOT";
    const summary = "A,SAP,DE0007164600,7,EUR,XETRA,SUMMARY";
    const file = parsePositionsFile([header, summary, lot].join("\n"), NOW);
    expect(file.positions.map((row) => [row.exchange, row.shares])).toEqual([["XETRA", 7], ["TRADEGATE", 3]]);
    const same = summary.replace("XETRA", "TRADEGATE");
    for (const rows of [[same, lot], [lot, same]]) {
      const normal = parsePositionsFile([header, ...rows, lot.replace("A,", "B,")].join("\n"), NOW);
      expect(normal.positions.map((row) => row.shares)).toEqual([10]);
    }
    const malformed = parsePositionsFile([header, same.replace(",7,", ",bad,"), lot].join("\n"), NOW);
    expect(malformed.skipped.map((row) => row.kind)).toEqual(["noShares"]);
    expect(malformed.positions).toMatchObject([{ shares: 3, lines: [3] }]);
    const legacy = parsePositionsFile([header, summary.replace("XETRA", ""), lot.replace("TRADEGATE", "")].join("\n"), NOW);
    expect(legacy.positions).toMatchObject([{ shares: 7, lines: [2] }]);
  });

  test("Flex uses an explicit venue only when the partial identity reconciles", () => {
    const header = "ClientAccountID,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail";
    const summary = "A,SAP,DE0007164600,7,EUR,,SUMMARY";
    const lot = "A,SAP,DE0007164600,7,EUR,TRADEGATE,LOT";
    const read = (...rows: string[]) => parsePositionsFile([header, ...rows].join("\n"), NOW);
    for (const pair of [[summary, lot], [summary.replace(",,", ",TRADEGATE,"), lot.replace("TRADEGATE", "")]]) {
      for (const rows of [pair, [...pair].reverse()]) {
        expect(read(...rows).positions).toMatchObject([{ exchange: "TRADEGATE", shares: 7 }]);
        const mismatch = read(...rows.map((row) => row.endsWith("LOT") ? row.replace(",7,", ",3,") : row));
        expect(mismatch.positions).toEqual([]);
        expect(mismatch.skipped.map((row) => row.kind)).toEqual(["flexCoverage", "flexCoverage"]);
      }
    }
    const xetra = lot.replace("TRADEGATE", "XETRA").replace(",7,", ",3,");
    const tradegate = lot.replace(",7,", ",4,");
    expect(read(summary, xetra, tradegate).positions.map((row) => [row.exchange, row.shares]))
      .toEqual([["XETRA", 3], ["TRADEGATE", 4]]);
    for (const extra of [[], [lot.replace("TRADEGATE", "").replace(",7,", ",2,")]]) {
      const file = read(summary.replace(",7,", ",9,"), xetra, tradegate, ...extra, lot.replace("A,", "B,"));
      expect(file.positions).toEqual([]);
      expect(file.skipped.every((row) => row.kind === "flexCoverage")).toBe(true);
    }
    expect(read(summary, lot.replace("A,", "B,")).positions).toMatchObject([{ shares: 14 }]);
    expect(read(summary, lot.replace("EUR", "USD")).positions.map((row) => row.shares)).toEqual([7, 7]);
    expect(read("A,0700,KYG875721634,7,HKD,,SUMMARY", "A,80700,KYG875721634,7,CNY,HKEX,LOT")
      .positions.map((row) => row.ticker)).toEqual(["0700:HKG", "80700:HKG"]);
  });

  test("Flex reconciles compatible partial identifiers before adding rows across headers", () => {
    const header = "ClientAccountID,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail,Trading Currency";
    const summary = "A,SAP,DE0007164600,7,EUR,,SUMMARY,EUR";
    const lot = "A,SAP,DE0007164600,7,EUR,TRADEGATE,LOT,EUR";
    for (const [first, second] of [
      [summary.slice(0, -3), lot],
      [summary.replace("SAP", ""), lot],
      [summary.replace("DE0007164600", ""), lot],
      [summary, lot.slice(0, -3)],
      [summary, lot.replace("SAP", "")],
      [summary, lot.replace("DE0007164600", "")],
      [summary.replace(",,SUMMARY", ",TRADEGATE,SUMMARY").replace("DE0007164600", ""), lot],
      [summary, lot],
    ] as const) {
      for (const rows of [[first, second], [second, first]]) {
        for (const between of [[], [header]]) {
          const csv = [header, rows[0], ...between, rows[1]].join("\n");
          const file = parsePositionsFile(csv, NOW);
          expect(file.skipped).toEqual([]);
          expect(file.positions).toMatchObject([{
            ticker: "SAP", isin: "DE0007164600", lookupSymbol: "DE0007164600", listingCurrency: "EUR", exchange: "TRADEGATE", shares: 7,
          }]);
          const short = parsePositionsFile(csv.replace(",7,EUR,TRADEGATE,LOT", ",4,EUR,TRADEGATE,LOT"), NOW);
          expect(short.positions).toEqual([]);
          expect(short.skipped.map((row) => row.kind)).toEqual(["flexCoverage", "flexCoverage"]);
        }
      }
    }
  });

  test("Flex aliases respect accounts, counters and the broker's own venue", () => {
    const header = "ClientAccountID,Model,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail";
    const read = (...rows: string[]) => parsePositionsFile([header, ...rows].join("\n"), NOW);
    const summary = "A,M,SAP,DE0007164600,7,EUR,TDG,SUMMARY";
    const lot = "A,M,sap,DE0007164600,7,EUR,TRADEGATE,LOT";
    expect(read(summary, header, lot).positions).toMatchObject([{ shares: 7 }]);
    expect(read(summary, header.replace("ClientAccountID,Model", "Model,ClientAccountID"), lot.replace("A,M", "M,A"))
      .positions).toMatchObject([{ shares: 7 }]);
    expect(read(summary, lot.replace("sap", "SAP:XETRA")).positions).toEqual([]);
    expect(read(summary, header, lot.replace("TRADEGATE", "XETRA")).positions.map((row) => row.shares)).toEqual([7, 7]);
    expect(read(summary, header, lot.replace("A,M", "B,M")).positions.map((row) => row.shares)).toEqual([7, 7]);
    expect(read(summary, header, lot.replace("A,M", "A,N")).positions.map((row) => row.shares)).toEqual([7, 7]);
    expect(read("A,M,BRK.B,US0846707026,7,USD,NYSE,SUMMARY", header, "A,M,BRK/B,US0846707026,7,USD,NYSE,LOT")
      .positions).toMatchObject([{ shares: 7 }]);
    const hk = read("A,M,00700.HK,KYG875721634,7,HKD,,SUMMARY", header,
      "A,M,700,KYG875721634,7,HKD,HKEX,LOT", "A,M,80700,KYG875721634,8,CNY,HKEX,LOT");
    expect(hk.positions.map((row) => [row.ticker, row.shares])).toEqual([["0700:HKG", 7], ["80700:HKG", 8]]);
  });

  test("Flex compares account and model values across repeated headers", () => {
    const columns = "Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail";
    const section = (fields: string, values: string, level: string) =>
      [`${fields},${columns}`, `${values},SAP,DE0007164600,7,EUR,TRADEGATE,${level}`];
    for (const [left, a, right, b, shares] of [
      ["AccountID", "A", "ClientAccountID", "A", 7],
      ["AccountID,Model", "A,", "AccountID", "A", 7],
      ["AccountID,ClientAccountID", "A,A", "ClientAccountID", "A", 7],
      ["Model,AccountID", "M,A", "ClientAccountID,Model", "A,M", 7],
      ["AccountID", "A", "ClientAccountID", "B", 14],
      ["AccountID,Model", "A,M", "ClientAccountID,Model", "A,N", 14],
      ["AccountID", "A", "ClientAccountID,Model", "B,M", 14],
      ["AccountID", "A", "ClientAccountID,Model", "A,M", null],
      ["AccountID,Model", "A,M", "ClientAccountID,Model", "A,", null],
      ["AccountID,Model", ",M", "ClientAccountID,Model", "A,M", null],
      ["AccountID,ClientAccountID", "A,B", "ClientAccountID", "A", null],
    ] as const) {
      const summary = section(left, a, "SUMMARY");
      const lot = section(right, b, "LOT");
      for (const rows of [[...summary, ...lot], [...lot, ...summary]]) {
        const file = parsePositionsFile(rows.join("\n"), NOW);
        expect(file.positions.map((row) => row.shares)).toEqual(shares === null ? [] : [shares]);
        expect(file.skipped.map((row) => row.kind)).toEqual(shares === null ? ["flexCoverage", "flexCoverage"] : []);
      }
    }

    const mixed = parsePositionsFile([
      ...section("AccountID", "A", "SUMMARY"),
      ...section("ClientAccountID,Model", "A,M", "SUMMARY"),
      ...section("ClientAccountID,Model", "A,M", "LOT"),
      "B,N,AAPL,US0378331005,3,USD,NASDAQ,LOT",
    ].join("\n"), NOW);
    expect(mixed.positions).toMatchObject([{ symbol: "AAPL", shares: 3 }]);
    expect(mixed.skipped.map((row) => row.kind)).toEqual(["flexCoverage", "flexCoverage"]);
  });

  test("Flex market labels require coverage on a compatible exchange within the same scope", () => {
    const header = "ClientAccountID,Model,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail,Trading Currency";
    const read = (...rows: string[]) => parsePositionsFile([header, ...rows].join("\n"), NOW);
    for (const [ticker, isin, currency, market, exchange] of [
      ["AAPL", "US0378331005", "USD", "US", "NASDAQ"],
      ["600519", "CNE0000018R8", "CNY", "CN", "SSE"],
    ] as const) {
      const row = (venue: string, level: string, shares = 7, model = "") =>
        `A,${model},${ticker},${isin},${shares},${currency},${venue},${level},${currency}`;
      for (const [summary, lot] of [[market, exchange], [exchange, market], [exchange, exchange]] as const) {
        for (const reverse of [false, true]) {
          const pair = (shares: number, model = "") => {
            const rows = [row(summary, "SUMMARY"), row(lot, "LOT", shares, model)];
            return reverse ? rows.reverse() : rows;
          };
          const file = read(...pair(7));
          expect(file.positions).toMatchObject([{ ticker, isin, exchange, shares: 7 }]);
          expect(file.skipped).toEqual([]);
          for (const rows of [pair(7, "M"), ...(summary === lot ? [] : [pair(4)])]) {
            const refused = read(...rows);
            expect(refused.positions).toEqual([]);
            expect(refused.skipped.map((r) => r.kind)).toEqual(["flexCoverage", "flexCoverage"]);
          }
        }
      }
      const unrelated = row("XETRA", "LOT", 4);
      const summary = row(market, "SUMMARY");
      for (const rows of [[summary, unrelated], [unrelated, summary]]) {
        const file = read(...rows);
        expect(file.positions.map((p) => p.shares).sort()).toEqual([4, 7]);
        expect(file.skipped).toEqual([]);
      }
      const mixed = read(summary, row(exchange, "LOT"), unrelated);
      expect(mixed.positions.map((p) => [p.exchange, p.shares])).toEqual([[exchange, 7], ["XETRA", 4]]);
      expect(read(summary, row(exchange, "LOT", 2), unrelated, row("", "LOT", 1)).positions).toEqual([]);
    }
  });

  test("a Flex market subtotal preserves separate exchanges only with a complete breakdown", () => {
    const header = "ClientAccountID,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail";
    const read = (...rows: string[]) => parsePositionsFile([header, ...rows].join("\n"), NOW);
    const summary = "A,AAPL,US0378331005,7,USD,US,SUMMARY";
    const nasdaq = "A,AAPL,US0378331005,3,USD,NASDAQ,LOT";
    const nyse = "A,AAPL,US0378331005,4,USD,NYSE,LOT";
    const split = [["NASDAQ", 3], ["NYSE", 4]];
    for (const rows of [[summary, nasdaq, nyse], [nyse, nasdaq, summary]]) {
      expect(read(...rows).positions.map((p) => [p.exchange, p.shares]).sort()).toEqual(split);
      expect(read(...rows.map((r) => r.replace(",7,", ",9,"))).positions).toEqual([]);
    }
    const explicit = nasdaq.replace("LOT", "SUMMARY");
    for (const rows of [[explicit, nyse], [nyse, explicit]]) {
      expect(read(...rows).positions.map((p) => [p.exchange, p.shares]).sort()).toEqual(split);
    }
  });

  test("Flex market labels respect the venue and share class in the symbol", () => {
    const header = "AccountID,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail";
    for (const [summary, lot, exchange] of [
      ["A,BRK-B,US0846707026,7,USD,US,SUMMARY", "A,BRK.B,US0846707026,7,USD,NYSE,LOT", "NYSE"],
      ["A,600519.SS,CNE0000018R8,7,CNY,CN,SUMMARY", "A,600519,CNE0000018R8,7,CNY,SSE,LOT", "SSE"],
      ["A,AAPL:NASDAQ,US0378331005,7,USD,US,SUMMARY", "A,AAPL,US0378331005,7,USD,NASDAQ,LOT", "NASDAQ"],
    ] as const) {
      const read = (detail: string) => parsePositionsFile([header, summary, detail].join("\n"), NOW);
      expect(read(lot).positions).toMatchObject([{ exchange, shares: 7 }]);
      expect(read(lot.replace(",7,", ",4,")).positions).toEqual([]);
    }
  });

  test("Flex SMART summaries reconcile Hong Kong code spellings with their HKEX lot", () => {
    const header = "ClientAccountID,Model,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail";
    const row = (symbol: string, venue: string, level: string, shares = 7) =>
      `A,M,${symbol},KYG875721634,${shares},HKD,${venue},${level}`;
    for (const [summary, lot] of [["00700", "700"], ["700", "00700"], ["00700", "0700"], ["0700", "00700"]] as const) {
      for (const rows of [
        [row(summary, "SMART", "SUMMARY"), row(lot, "HKEX", "LOT")],
        [row(lot, "HKEX", "LOT"), row(summary, "SMART", "SUMMARY")],
      ]) {
        const file = parsePositionsFile([header, ...rows].join("\n"), NOW);
        expect(file.positions).toMatchObject([{ ticker: "0700", isin: "KYG875721634", exchange: "HKEX", shares: 7 }]);
        expect(file.skipped).toEqual([]);
        const mismatch = parsePositionsFile([header, row(summary, "SMART", "SUMMARY"), row(lot, "HKEX", "LOT", 4)].join("\n"), NOW);
        expect(mismatch.positions).toEqual([]);
        expect(mismatch.skipped.map((entry) => entry.kind)).toEqual(["flexCoverage", "flexCoverage"]);
      }
    }
    const distinctCode = parsePositionsFile([
      header, row("00700", "SMART", "SUMMARY"),
      "A,M,80700,KYG875721634,7,CNY,HKEX,LOT",
    ].join("\n"), NOW);
    expect(distinctCode.positions.map((position) => [position.ticker, position.exchange, position.shares]))
      .toEqual([["00700", "SMART", 7], ["80700:HKG", "HKG", 7]]);
    const distinctVenue = parsePositionsFile([header, row("00700", "SMART", "SUMMARY"), row("0700", "XETRA", "LOT")].join("\n"), NOW);
    expect(distinctVenue.positions.map((position) => [position.exchange, position.shares]))
      .toEqual([["SMART", 7], ["XETRA", 7]]);
    const distinctIsin = parsePositionsFile([
      header, "A,M,00700,US0378331005,7,HKD,SMART,SUMMARY", "A,M,0700,KYG875721634,7,HKD,HKEX,LOT",
    ].join("\n"), NOW);
    expect(distinctIsin.positions.map((position) => [position.isin, position.shares]))
      .toEqual([["US0378331005", 7], ["KYG875721634", 7]]);
  });

  test("an ambiguous Flex identity cannot bridge currencies or leave a partial account total", () => {
    const header = "ClientAccountID,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail,Trading Currency";
    const file = parsePositionsFile([
      header, "A,,DE0007164600,7,EUR,,SUMMARY,", header,
      "A,SAP,DE0007164600,3,EUR,XETRA,LOT,EUR", "A,SAP,DE0007164600,4,EUR,TRADEGATE,LOT,USD",
      "B,SAP,,2,EUR,XETRA,LOT,EUR", "B,AAPL,US0378331005,5,USD,NASDAQ,LOT,USD",
    ].join("\n"), NOW);
    expect(file.skipped.map((row) => row.kind)).toEqual(Array(4).fill("flexCoverage"));
    expect(file.positions).toMatchObject([{ symbol: "AAPL", shares: 5 }]);

    const ambiguous = parsePositionsFile([
      header, "A,SAP,,7,EUR,,SUMMARY,EUR", "A,SAP,DE0007164600,3,EUR,XETRA,LOT,EUR",
      "A,SAP,US0378331005,4,EUR,TRADEGATE,LOT,EUR", "B,,DE0007164600,2,EUR,XETRA,LOT,EUR",
    ].join("\n"), NOW);
    expect(ambiguous.positions).toEqual([]);
    expect(ambiguous.skipped.map((row) => row.kind)).toEqual(Array(4).fill("flexCoverage"));

    for (const lot of ["A,SAP,,7,EUR,TRADEGATE,LOT,EUR", ",SAP,DE0007164600,7,EUR,TRADEGATE,LOT,EUR"]) {
      const unlinked = parsePositionsFile([header, "A,,DE0007164600,7,EUR,,SUMMARY,", header, lot].join("\n"), NOW);
      expect(unlinked.positions).toEqual([]);
      expect(unlinked.skipped.map((row) => row.kind)).toEqual(["flexCoverage", "flexCoverage"]);
    }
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

  test("an incomplete row cannot choose between distinct listings by file order", () => {
    const header = "Ticker;ISIN;Quantity;Exchange;Currency";
    const listings = ["IWDA;IE00B4L5Y983;10;AMS;EUR", "EUNL;IE00B4L5Y983;5;XETRA;EUR"];
    const partial = ";IE00B4L5Y983;2;;EUR";
    for (const order of [listings, [...listings].reverse()]) {
      for (const rows of [[partial, ...order], [...order, partial]]) {
        expect(() => parsePositionsFile([header, ...rows].join("\n"), NOW)).toThrow(/Ambiguous rows/);
      }
    }
  });

  test("rows of one ISIN on different listings stay apart, each with a key of its own; compatible rows add up", () => {
    const file = parsePositionsFile([
      "Ticker;ISIN;Quantity;Exchange;Currency",
      "IWDA;IE00B4L5Y983;10;AMS;EUR",
      "EUNL;IE00B4L5Y983;5;XETRA;EUR",
      ";IE00B4L5Y983;2;AMS;EUR",
      "SAP;DE0007164600;3;Xetra;EUR",
      "SAP;DE0007164600;4;XETRA;EUR",
    ].join("\n"), NOW);
    expect(file.positions.map((position) => [position.lookupSymbol, position.symbol, position.shares, position.exchange, position.lines])).toEqual([
      // The third row identifies the Amsterdam listing by venue.
      ["IE00B4L5Y983@IWDA/AMS/EUR", "IWDA", 12, "AMS", [2, 4]],
      ["IE00B4L5Y983@EUNL/XETRA/EUR", "EUNL", 5, "XETRA", [3]],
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

  test("a row whose symbol is not a ticker, one without shares, and rows of one symbol in two currencies are skipped", () => {
    const file = parsePositionsFile("Symbol,Shares,Avg Cost,Currency\nSee note 1,3,10,USD\nAMZN,,180,USD\nNESN,10,90,CHF\nNESN,5,95,EUR\n", NOW);
    expect(file.positions).toEqual([]);
    expect(skipped(file)).toEqual([
      ["See note 1", SKIP_REASONS.notSymbol],
      ["AMZN", SKIP_REASONS.noShares],
      ["NESN", `${SKIP_REASONS.currencies} (CHF, EUR)`],
      ["NESN", `${SKIP_REASONS.currencies} (CHF, EUR)`],
    ]);
  });
});
