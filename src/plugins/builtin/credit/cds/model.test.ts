import { MISSING_VALUE } from "../../../../utils/format";
import { describe, expect, test } from "bun:test";
import type { CloudCdsHistoryPointPayload, CloudCdsLevelPayload, CloudCdsTradePayload } from "../../../../api-client";
import {
  cdsObservationOf,
  formatNotional,
  formatPoints,
  formatPointsMove,
  quotedPoints,
  issuerGroupKey,
  issuerListSort,
  lastTradeOf,
  newerPrintThanLevel,
  noLevelMessage,
  normalizeCdsTrades,
  sortIssuers,
  spreadLevelsOf,
  spreadPoints,
  resolveIssuerQuery,
  spreadChartPoints,
  spreadFigures,
  spreadSummary,
  spreadToBasisPoints,
  summarizeIssuers,
  tradesForEntity,
  tradesForIssuer,
  withSpreadLevels,
  type IssuerSortPreference,
} from "./model";
import { debtIssuingEntity } from "../../shared/debt-issuers";
import { cdxDay, levelKinds } from "../credit-boards/model";
import { cdsModule } from "./index";
import { loadCdsActivity, loadCdsLevels, loadCdsSpreadHistory, loadEntityCdsActivity } from "./client";
import { cdsCoverageOf } from "./coverage";
import { cdsHeadless } from "./headless";
import { SINGLE_NAME_CDS_SERIES } from "./series";
import { loadSovrBoard } from "../credit-boards/client";
import { apiClient, setCloudApiFetchTransport } from "../../../../api-client";
import { verifiedUser } from "../../../../test-support/cloud-api";
import { buildOverviewCds } from "../../equities/ticker-detail/overview/model";
import { cloudCdsHistoryPath, cloudCdsLevelsPath } from "../../../../api-client/paths";
import { fetchBondTape, issuerFallbackText } from "../trace-bonds/client";
import { setHttpFetchTransport } from "../../../../utils/http-transport";

function payload(overrides: Partial<CloudCdsTradePayload> = {}): CloudCdsTradePayload {
  return {
    disseminationId: "1",
    originalDisseminationId: null,
    actionType: "NEWT",
    eventTimestamp: "2026-08-25T14:30:00Z",
    executionTimestamp: "2026-08-25T14:30:00Z",
    effectiveDate: null,
    expirationDate: null,
    maturityDate: "2031-06-20",
    issuerName: "Oracle Corporation",
    underlierId: null,
    underlierIdSource: null,
    upi: null,
    upiFisn: null,
    upiUnderlierName: null,
    notionalAmount: 5_000_000,
    notionalCapped: false,
    notionalCurrency: "USD",
    // Raw DTCC decimals: 0.01 is a 100bp coupon.
    fixedRate: 0.01,
    reportedSpread: null,
    spreadNotation: null,
    upfrontAmount: null,
    upfrontCurrency: null,
    ...overrides,
  };
}

describe("CDS spread units", () => {
  test("converts reported spreads to basis points by notation", () => {
    // Notation code "3" is what the raw DTCC feed carries for a decimal spread.
    expect(spreadToBasisPoints(0.00256, "3")).toBeCloseTo(25.6, 6);
    expect(spreadToBasisPoints(0.00256, "Decimal")).toBeCloseTo(25.6, 6);
    // Unlabelled raw values are decimals too, not percent.
    expect(spreadToBasisPoints(0.00256, null)).toBeCloseTo(25.6, 6);
    expect(spreadToBasisPoints(25.6, "BPS")).toBe(25.6);
    expect(spreadToBasisPoints(250, "4")).toBe(250);
    expect(spreadToBasisPoints(25.6, "Basis points")).toBe(25.6);
    expect(spreadToBasisPoints(0.256, "Percentage")).toBeCloseTo(25.6, 6);
    expect(spreadToBasisPoints(null, "3")).toBeNull();
  });

  test("withholds unsupported notation without confusing known zero or negative spreads", () => {
    expect(["1", "Monetary amount", "Other", "basis unknown", "percent of price", "-4", "3-"].map((unit) =>
      spreadToBasisPoints(2.5, unit))).toEqual([null, null, null, null, null, null, null]);
    expect([0, -25].map((value) => spreadToBasisPoints(value, "4"))).toEqual([0, -25]);
    expect(spreadToBasisPoints(Number.MAX_VALUE, "3")).toBeNull();
    const [monetary] = normalizeCdsTrades([payload({ reportedSpread: 2.5, spreadNotation: "1" })]);
    expect(monetary).toMatchObject({ reportedSpread: 2.5, spreadNotation: "1", spreadBp: null, couponBp: 100 });
  });
});

describe("normalizeCdsTrades", () => {
  test("keeps the reported spread only, and falls back through issuer names", () => {
    const [withSpread, withoutName] = normalizeCdsTrades([
      payload({ reportedSpread: 0.00256, spreadNotation: "3", fixedRate: 0.05 }),
      payload({ disseminationId: "2", issuerName: null, upiUnderlierName: "ACME INC" }),
    ]);
    expect(withSpread!.spreadBp).toBeCloseTo(25.6, 6);
    expect(withSpread!.couponBp).toBeCloseTo(500, 6);
    // A missing spread is never back-solved from coupon or upfront.
    expect(withoutName!.spreadBp).toBeNull();
    expect(withoutName!.couponBp).toBeCloseTo(100, 6);
    expect(withoutName!.issuer).toBe("ACME INC");
  });

  test("dates a trade by execution time so a late correction is not a new print", () => {
    const [corrected, noExecution, unusableExecution] = normalizeCdsTrades([
      payload({
        actionType: "CORR",
        originalDisseminationId: "9",
        executionTimestamp: "2026-08-18T09:15:00Z",
        eventTimestamp: "2026-08-25T14:30:00Z",
      }),
      payload({ disseminationId: "2", executionTimestamp: null }),
      payload({ disseminationId: "3", executionTimestamp: "not-a-date" }),
    ]);
    expect(corrected!.eventAt).toBe(Date.parse("2026-08-18T09:15:00Z"));
    expect(noExecution!.eventAt).toBe(Date.parse("2026-08-25T14:30:00Z"));
    expect(unusableExecution!.eventAt).toBe(Date.parse("2026-08-25T14:30:00Z"));
  });

  test("drops reports with an unusable timestamp instead of dating them to 1970", () => {
    expect(normalizeCdsTrades([
      payload({ executionTimestamp: null, eventTimestamp: "not-a-date" }),
    ])).toHaveLength(0);
  });

  test("reads a print without a coupon whose upfront is the quote in points as points, never a spread", () => {
    // Whirlpool, 27 Oct 2026: 6.5 and 15.25 in the spread field beside 6.4 and 15.1 points of upfront.
    const whirlpool = { issuerName: "Whirlpool Corp", fixedRate: null, spreadNotation: "3", notionalCapped: true };
    const [dec28, dec29, small, coupon, bare] = normalizeCdsTrades([
      payload({ ...whirlpool, reportedSpread: 0.00065, upfrontAmount: 319_861 }),
      payload({ ...whirlpool, disseminationId: "2", reportedSpread: 0.001525, upfrontAmount: 757_361 }),
      payload({ ...whirlpool, disseminationId: "3", reportedSpread: 0.00065, notionalAmount: 3_000_000, upfrontAmount: 191_917 }),
      // With a coupon, or without an upfront that reads as the same points, the field is a spread.
      payload({ disseminationId: "4", fixedRate: 0.01, reportedSpread: 0.0949, spreadNotation: "3", upfrontAmount: 1_232_374 }),
      payload({ ...whirlpool, disseminationId: "5", reportedSpread: 0.0949, upfrontAmount: 1_232_374 }),
    ]);
    expect([dec28, dec29, small].map((trade) => [trade!.pointsUpfront, trade!.spreadBp])).toEqual([[6.5, null], [15.25, null], [6.5, null]]);
    expect(coupon).toMatchObject({ pointsUpfront: null, couponBp: 100 });
    expect(coupon!.spreadBp).toBeCloseTo(949, 6);
    expect(bare!.pointsUpfront).toBeNull();
    expect(bare!.spreadBp).toBeCloseTo(949, 6);
    // A points print never stands in for the issuer's latest spread.
    expect(summarizeIssuers([dec28!, dec29!])[0]!.latestSpreadBp).toBeNull();
  });

  test("marks capped notionals so a floor is not read as the trade size", () => {
    expect(formatNotional({ notional: 5_000_000, notionalCapped: true })).toBe("5M+");
    expect(formatNotional({ notional: 5_000_000, notionalCapped: false })).toBe("5M");
    expect(formatNotional({ notional: null, notionalCapped: false })).toBe(MISSING_VALUE);
  });
});

describe("summarizeIssuers", () => {
  const trades = normalizeCdsTrades([
    payload({ disseminationId: "a", executionTimestamp: "2026-08-25T10:00:00Z", reportedSpread: 0.009, spreadNotation: "3" }),
    payload({ disseminationId: "b", executionTimestamp: "2026-08-25T14:00:00Z", reportedSpread: null }),
    payload({ disseminationId: "c", executionTimestamp: "2026-08-25T12:00:00Z", reportedSpread: 0.011, spreadNotation: "3" }),
    payload({ disseminationId: "d", executionTimestamp: "2026-08-25T09:00:00Z", issuerName: "Ford Motor Company" }),
  ]);

  test("groups by issuer with count, last trade, and the newest available spread", () => {
    const summaries = summarizeIssuers(trades);
    const oracle = summaries.find((row) => row.issuer === "Oracle Corporation")!;
    expect(oracle.trades).toBe(3);
    expect(oracle.lastTradeAt).toBe(Date.parse("2026-08-25T14:00:00Z"));
    // The newest print carried no spread, so the last quoted level survives.
    expect(oracle.latestSpreadBp).toBeCloseTo(110, 6);
    expect(summaries.find((row) => row.issuer === "Ford Motor Company")!.latestSpreadBp).toBeNull();
  });

  test("ranks by the 5Y level or its 1W or 1M move, widest first, names without one last", () => {
    const levels = spreadLevelsOf([
      { issuer: "Oracle Corporation", spreadBp: 160, date: "2026-08-25", change1W: 28.1, change1M: 75.4 },
      { issuer: "Ford Motor Company", spreadBp: 157, date: "2026-08-25", change1W: 0.9, change1M: null },
    ]);
    const rows = withSpreadLevels(summarizeIssuers([
      ...trades,
      ...normalizeCdsTrades([payload({ disseminationId: "e", executionTimestamp: "2026-08-25T08:00:00Z", issuerName: "Acme Corp" })]),
    ]), levels);
    const order = (sort: string) => sortIssuers(rows, issuerListSort(sort)).map((row) => row.issuer);
    expect(order("1w")).toEqual(["Oracle Corporation", "Ford Motor Company", "Acme Corp"]);
    expect(order("1m")[0]).toBe("Oracle Corporation");
    expect(order("1m").slice(1).toSorted()).toEqual(["Acme Corp", "Ford Motor Company"]);
    expect(order("spread")).toEqual(["Oracle Corporation", "Ford Motor Company", "Acme Corp"]);
    // Most active stays the list's own order, and an unknown sort keeps it.
    expect(issuerListSort("trades")).toEqual({ columnId: "trades", direction: "desc" });

    // Names quoted in points rank as their own group after the bp names, in either direction, and without one last.
    const quoted = withSpreadLevels(summarizeIssuers([
      ...trades,
      ...normalizeCdsTrades([
        payload({ disseminationId: "e", executionTimestamp: "2026-08-25T08:00:00Z", issuerName: "Acme Corp" }),
        payload({ disseminationId: "v", executionTimestamp: "2026-08-25T08:00:00Z", issuerName: "VIRGIN MEDIA FINANCE PLC" }),
        payload({ disseminationId: "s", executionTimestamp: "2026-08-25T08:00:00Z", issuerName: "Staples, Inc." }),
      ]),
    ]), spreadLevelsOf([
      { issuer: "Oracle Corporation", spreadBp: 160, date: "2026-08-25", change1W: 28.1, change1M: 75.4 },
      { issuer: "Ford Motor Company", spreadBp: 157, date: "2026-08-25", change1W: 0.9, change1M: null },
      {
        issuer: "VIRGIN MEDIA FINANCE PLC", spreadBp: 18654.4, date: "2026-08-25", change1W: 15266.3, change1M: 17418.4,
        quote: "upfront", couponBp: 500, upfrontPts: 57.65, change1WPts: 10.9, change1MPts: 36.1,
      },
      // A stale level: no moves, in bp or points.
      { issuer: "Staples, Inc.", spreadBp: 2252.5, date: "2026-08-14", quote: "upfront", couponBp: 500, upfrontPts: 36.66 },
    ]));
    const quotedOrder = (sort: IssuerSortPreference) => sortIssuers(quoted, sort).map((row) => row.issuer);
    expect(quotedOrder(issuerListSort("spread")))
      .toEqual(["Oracle Corporation", "Ford Motor Company", "VIRGIN MEDIA FINANCE PLC", "Staples, Inc.", "Acme Corp"]);
    expect(quotedOrder({ columnId: "spread", direction: "asc" }))
      .toEqual(["Ford Motor Company", "Oracle Corporation", "Staples, Inc.", "VIRGIN MEDIA FINANCE PLC", "Acme Corp"]);
    expect(quotedOrder(issuerListSort("1m")))
      .toEqual(["Oracle Corporation", "VIRGIN MEDIA FINANCE PLC", "Acme Corp", "Ford Motor Company", "Staples, Inc."]);
    expect(quotedOrder(issuerListSort("1w")).slice(0, 3)).toEqual(["Oracle Corporation", "Ford Motor Company", "VIRGIN MEDIA FINANCE PLC"]);
    expect(issuerListSort("bogus")).toEqual({ columnId: "trades", direction: "desc" });
  });
});

describe("generic obligation names", () => {
  // Verbatim `UPI Underlier Name` values seen dominating the live market view.
  const GENERIC = [
    "SR NT",
    "SR NT 144A",
    "NT",
    "SR GTD NT 144A",
    "No name obtainable",
    "MEDIUM TERM NOTES EUR 2.3750 S.10/CALL",
    "MEDIUM TERM NOTES EUR 0.6250 S.001STLA/CALL",
    "GLOBAL BD",
  ];

  function unnamed(id: string, upiUnderlierName: string | null) {
    return payload({ disseminationId: id, issuerName: null, upiUnderlierName });
  }

  test("drops records whose only name is a generic obligation label", () => {
    const rows = normalizeCdsTrades([
      ...GENERIC.map((name, index) => unnamed(`g${index}`, name)),
      unnamed("empty", ""),
      unnamed("missing", null),
    ]);
    expect(rows).toEqual([]);
  });

  test("accepts UPI underlier names that identify an issuer", () => {
    const rows = normalizeCdsTrades([
      unnamed("t", "Tencent Holdings Limited"),
      unnamed("i", "Iron Mtn In"),
      unnamed("b", "Iceland Bondco PLC"),
      unnamed("d", "DT.BANK MTN 17/20"),
    ]);
    expect(rows.map((row) => row.issuer)).toEqual(["Tencent Holdings Limited", "Iron Mtn In", "Iceland Bondco PLC"]);
  });

  test("keeps a reported issuer name and never falls back to an underlier id", () => {
    const rows = normalizeCdsTrades([
      payload({ disseminationId: "b", issuerName: "Broadcom Inc", upiUnderlierName: "SR NT 144A" }),
      payload({ disseminationId: "x", issuerName: null, upiUnderlierName: null, underlierId: "US11135FAX50" }),
    ]);
    expect(rows.map((row) => row.issuer)).toEqual(["Broadcom Inc"]);
  });

  test("drops codes and bond descriptions the tape keys where the issuer goes", () => {
    // Issuer and UPI underlier names of prints on 25 and 26 Nov 2026 that `fn CDS --sort spread` listed as issuers.
    const rows = normalizeCdsTrades([
      payload({ disseminationId: "a", issuerName: "XS2211997239", upiUnderlierName: "CONVERTIBLE USD REGS/CALL" }),
      payload({ disseminationId: "b", issuerName: null, upiUnderlierName: "EUR 1,125 GLENCORE CAPITA (REGS/32) 20-2028" }),
      payload({ disseminationId: "c", issuerName: "HK5754", upiUnderlierName: "EUR 1,125 GLENCORE CAPITA (REGS/32) 20-2028" }),
      payload({ disseminationId: "d", issuerName: "US92332YAB74", upiUnderlierName: "SR SECD NT 144A" }),
      payload({ disseminationId: "e", issuerName: "FR0013216926", upiUnderlierName: "1,208%16-031128 EMTN" }),
      payload({ disseminationId: "f", issuerName: null, upiUnderlierName: "TRANCHE # TR 14 01/09/2025" }),
      payload({ disseminationId: "g", issuerName: null, upiUnderlierName: "ALSTOM 0PCT21 11012029" }),
      payload({ disseminationId: "h", issuerName: null, upiUnderlierName: "NT DTD 04/03/2002" }),
      payload({ disseminationId: "i", issuerName: null, upiUnderlierName: "GTD SR NT REG S" }),
      payload({ disseminationId: "j", issuerName: null, upiUnderlierName: "SR NT SER 2024B" }),
      payload({ disseminationId: "k", issuerName: null, upiUnderlierName: "SR NON PFD CALL FIXED / FIXED NT" }),
      payload({ disseminationId: "l", issuerName: null, upiUnderlierName: "SR NT FIXED TO FLTG RATE" }),
      payload({ disseminationId: "m", issuerName: null, upiUnderlierName: "SHORT TERM NOTES EUR 2.3750 REGS/CALL/PRRED" }),
      payload({ disseminationId: "n", issuerName: null, upiUnderlierName: "GBP 6,125 SW (FINANCE) I (REGS/16) 25-2033" }),
      payload({ disseminationId: "o", issuerName: "XS1936208419", upiUnderlierName: null }),
      payload({ disseminationId: "p", issuerName: "FR001400YQA5", upiUnderlierName: null }),
      // Glued bond descriptions and pipe/seniority forms must be dropped whether in issuerName or upiUnderlierName.
      payload({ disseminationId: "s", issuerName: null, upiUnderlierName: "Mercedes-Benz Group AGMedium Term Notes v.17(27)" }),
      payload({ disseminationId: "t", issuerName: "Allianz Finance II B.V.EO-Med.-Term Nts 13(28) Ser.61", upiUnderlierName: "Allianz Finance II B.V.EO-Med.-Term Nts 13(28) Ser.61" }),
      payload({ disseminationId: "u", issuerName: null, upiUnderlierName: "Deutsche Bank AGMed.Term Nts.v.2018(2023)" }),
      payload({ disseminationId: "v", issuerName: null, upiUnderlierName: "Commerzbank AGFLR-MTN-Serie 995 v.22(27/28)" }),
      payload({ disseminationId: "w", issuerName: null, upiUnderlierName: "Vonovia SEMedium Term Notes v.21(21/29)" }),
      payload({ disseminationId: "x", issuerName: null, upiUnderlierName: "Schaeffler AGMTN v.2020(2020/2028)" }),
      payload({ disseminationId: "y", issuerName: "Planet Home Lending Sr Unsecured", upiUnderlierName: null }),
      payload({ disseminationId: "z", issuerName: "[BASF SE | BASGR 0 3/4 03/17/26]", upiUnderlierName: null }),
      // A named issuer keeps its rows whatever its bond is called.
      payload({ disseminationId: "q", issuerName: "CREDIT AGRICOLE SA", upiUnderlierName: "TRANCHE # TR 14 01/09/2025" }),
      payload({ disseminationId: "r", issuerName: "STMicroelectronics N.V.", upiUnderlierName: "CONVERTIBLE USD REGS/CALL" }),
      payload({ disseminationId: "z1", issuerName: "Mercedes-Benz Group AG", upiUnderlierName: "Mercedes-Benz Group AGMedium Term Notes v.17(27)" }),
      payload({ disseminationId: "z2", issuerName: "Deutsche Pfandbriefbank AG", upiUnderlierName: null }),
      payload({ disseminationId: "z3", issuerName: "SAShortline Holdings Inc.", upiUnderlierName: null }),
      payload({ disseminationId: "z4", issuerName: "Bismuth PropCo Series LLC", upiUnderlierName: null }),
    ]);
    expect(rows.map((row) => row.issuer)).toEqual([
      "CREDIT AGRICOLE SA",
      "STMicroelectronics N.V.",
      "Mercedes-Benz Group AG",
      "Deutsche Pfandbriefbank AG",
      "SAShortline Holdings Inc.",
      "Bismuth PropCo Series LLC",
    ]);
  });

  test("filters single-entity trades to the resolved reference entity, keeping equivalent legal spellings and excluding distinct entities", () => {
    const mixed = normalizeCdsTrades([
      payload({ disseminationId: "boc-1", issuerName: "Bank of China Limited" }),
      payload({ disseminationId: "boc-2", issuerName: "BANK OF CHINA LIMITED" }),
      payload({ disseminationId: "icbc", issuerName: "INDUSTRIAL AND COMMERCIAL BANK OF CHINA LIMITED" }),
      payload({ disseminationId: "exim", issuerName: "THE EXPORT-IMPORT BANK OF CHINA" }),
    ]);
    expect(tradesForEntity(mixed, "Bank of China Limited", true).map((row) => row.id)).toEqual(["boc-1", "boc-2"]);
    expect(tradesForEntity(mixed, "Bank of China", false).map((row) => row.id)).toEqual(["boc-1", "boc-2"]);

    const legalSpellings = normalizeCdsTrades([
      payload({ disseminationId: "db-ag", issuerName: "Deutsche Bank AG" }),
      payload({ disseminationId: "db-akt", issuerName: "Deutsche Bank Aktiengesellschaft" }),
      payload({ disseminationId: "db-trust", issuerName: "Deutsche Bank Trust Company Americas" }),
      payload({ disseminationId: "ul-nv", issuerName: "Unilever N.V." }),
      payload({ disseminationId: "ul-plc", issuerName: "Unilever plc" }),
    ]);
    expect(tradesForEntity(legalSpellings, "Deutsche Bank AG", true).map((row) => row.id)).toEqual(["db-ag", "db-akt"]);
    expect(tradesForEntity(legalSpellings, "Deutsche Bank Aktiengesellschaft", true).map((row) => row.id)).toEqual(["db-ag", "db-akt"]);
    expect(tradesForEntity(legalSpellings, "Unilever N.V.", true).map((row) => row.id)).toEqual(["ul-nv"]);
  });

  test("leaves the summary to real issuers when fake ones outnumber them", () => {
    const summaries = summarizeIssuers(normalizeCdsTrades([
      ...GENERIC.map((name, index) => unnamed(`g${index}`, name)),
      payload({ disseminationId: "b", issuerName: "Broadcom Inc", upiUnderlierName: "SR GTD NT 144A" }),
      payload({ disseminationId: "o", issuerName: "Oracle Corporation", upiUnderlierName: "SR NT" }),
    ]));
    expect(summaries.map((row) => row.issuer).sort()).toEqual(["Broadcom Inc", "Oracle Corporation"]);
  });
});

describe("issuer aliases", () => {
  // Spellings the deployed backend actually returns for one reference entity,
  // deliberately in an order where the best one is not the first seen.
  const ORACLE = ["ORACLE CORPORATION", "Oracle Cop", "Oracle Corporation"];
  const BOEING = ["THE BOEING COMPANY", "Boeing Co/The", "The Boeing Company"];

  const aliasTrades = normalizeCdsTrades([
    ...ORACLE.map((issuerName, index) => payload({
      disseminationId: `o${index}`,
      issuerName,
      executionTimestamp: `2026-08-25T1${index}:00:00Z`,
      reportedSpread: 0.009,
      spreadNotation: "3",
    })),
    ...BOEING.map((issuerName, index) => payload({
      disseminationId: `b${index}`,
      issuerName,
      executionTimestamp: `2026-08-25T0${index}:00:00Z`,
    })),
  ]);

  test("collapses case, punctuation, and legal-suffix aliases onto one key", () => {
    expect(new Set(ORACLE.map(issuerGroupKey))).toEqual(new Set(["oracle"]));
    expect(new Set(BOEING.map(issuerGroupKey))).toEqual(new Set(["boeing"]));
  });

  test("keeps meaningful words that distinguish real entities", () => {
    expect(issuerGroupKey("Oracle Holdings Corp")).not.toBe(issuerGroupKey("Oracle Corporation"));
    expect(issuerGroupKey("Boeing Capital Group")).not.toBe(issuerGroupKey("The Boeing Company"));
    expect(issuerGroupKey("Acme 2031 Ltd")).not.toBe(issuerGroupKey("Acme 2026 Ltd"));
    // A name that is only noise keeps its own row instead of an empty key.
    expect(issuerGroupKey("The Company")).toBe("the company");
  });

  test("counts every alias in one row and displays the best spelling", () => {
    const summaries = summarizeIssuers(aliasTrades);
    expect(summaries).toHaveLength(2);

    const oracle = summaries.find((row) => row.key === "oracle")!;
    expect(oracle.trades).toBe(3);
    expect(oracle.issuer).toBe("Oracle Corporation");

    const boeing = summaries.find((row) => row.key === "boeing")!;
    expect(boeing.trades).toBe(3);
    expect(boeing.issuer).toBe("The Boeing Company");
  });

  test("reads DTCC's `;` as the comma it stands for, in the name shown and the name matched", () => {
    const amazon = summarizeIssuers(normalizeCdsTrades(["Amazon.com;Inc.", "AMAZON.COM INC", "Amazon.com, Inc."].map((issuerName, index) => (
      payload({ disseminationId: `a${index}`, issuerName })
    ))));
    expect(amazon.map((row) => [row.issuer, row.trades])).toEqual([["Amazon.com, Inc.", 3]]);
    expect(normalizeCdsTrades([payload({ issuerName: "CCO Holdings;LLC" })])[0]!.issuer).toBe("CCO Holdings, LLC");
  });

  test("drills down on the key so aliases open together, each print under the one spelling", () => {
    expect(tradesForIssuer(aliasTrades, "oracle").map((row) => row.issuer)).toEqual(ORACLE.map(() => "Oracle Corporation"));
    expect(tradesForIssuer(aliasTrades, "boeing").map((row) => row.issuer)).toEqual(BOEING.map(() => "The Boeing Company"));
  });
});

describe("resolveIssuerQuery", () => {
  const ticker = { metadata: { ticker: "ORCL", name: "Oracle Corporation" } } as never;

  test("prefers tracked metadata and otherwise hands the loader a bare symbol", () => {
    expect(resolveIssuerQuery("ORCL", ticker)).toBe("Oracle Corporation");
    // Untracked: the loader expands this through instrument search.
    expect(resolveIssuerQuery("orcl", null)).toBe("ORCL");
    expect(resolveIssuerQuery(null, null)).toBeNull();
    // Charter's CDS trades as CCO Holdings: the tracked name would match nothing, so the loader maps the symbol.
    const charter = { metadata: { ticker: "CHTR", name: "Charter Communications, Inc." } } as never;
    expect(resolveIssuerQuery("CHTR", charter)).toBe("CHTR");
    // Optimum Communications' CDS trades as its operating issuer, CSC Holdings: `fn CDS OPTU` found nothing.
    const optimum = { metadata: { ticker: "OPTU", name: "Optimum Communications, Inc." } } as never;
    expect(resolveIssuerQuery("OPTU", optimum)).toBe("OPTU");
    expect(debtIssuingEntity("OPTU")).toBe("CSC Holdings, LLC");
  });

  test("a signal opens the pane on the entity it measured, sent as it is spelled", async () => {
    const { createInstance } = cdsModule.paneTemplates![0]!;
    const opened = (options: Parameters<NonNullable<typeof createInstance>>[1]) => createInstance!({ layout: { instances: [] } } as never, options);
    // CHTR carries its venue here, which no list of tickers with another debt issuer has.
    expect(opened({ symbol: "CHTR:NASDAQ", values: { issuer: "CCO Holdings, LLC", signalId: "f1" } })).toMatchObject({
      binding: { kind: "fixed", symbol: "CHTR:NASDAQ" }, params: { cdsEntity: "CCO Holdings, LLC", cdsEntityOf: "CHTR:NASDAQ" },
    });
    expect(opened({ symbol: "CHTR" })).not.toHaveProperty("params.cdsEntity");
    // One word in capitals would otherwise be looked up as a ticker.
    const asked: unknown[] = [];
    const activity = await loadEntityCdsActivity("SANOFI", async (params) => {
      asked.push(params.issuer);
      return { source: "", sources: [], asOf: null, trades: [] };
    });
    expect(asked).toEqual(["SANOFI"]);
    expect(activity.issuer).toBe("SANOFI");
  });
});

describe("CDS coverage of a listing", () => {
  const level = (issuer: string, overrides: Partial<CloudCdsLevelPayload> = {}): CloudCdsLevelPayload => ({
    issuer, spreadBp: 174.9, date: "2026-12-22", change1W: -0.1, change1M: 4.3, quote: "spread", ...overrides,
  });
  // As the covered list spelled them on 23 Dec 2026.
  const levels = [
    "Ford Motor Company", "Ford Motor Credit Co LLC", "T-Mobile USA Inc.", "CCO Holdings LLC", "Sirius XM Radio LLC", "General Electric Company",
    "Block Financial LLC", "EIDP, Inc.", "Dell Inc.", "Linde GmbH", "Simon Property Group L.P.", "Pfizer Inc.", "Rio Tinto Limited", "CA, Inc.",
    "Bayer Aktiengesellschaft", "SANOFI", "ENEL S.P.A.", "Hannover Rueck SE", "Telefonaktiebolaget L M Ericsson", "Nokia Oyj",
    "Travelers Cos Inc", "Natl Aust Bk Ltd", "AMERICA MOVIL S A BURSATIL CAP VARIABLE",
  ].map((issuer) => level(issuer));
  const covered = (ticker: string, exchange: string, name: string, more: { type?: string; quoteName?: string; currency?: string } = {}) => cdsCoverageOf(
    { metadata: { ticker, exchange, name, currency: more.currency ?? "USD", assetCategory: more.type ?? "STK", positions: [] } } as never,
    more.quoteName ? { quote: { name: more.quoteName } } as never : null, levels)?.issuer ?? null;

  test("names the entity a company's debt is issued by, else the company by its own name in any legal spelling", () => {
    expect(covered("TMUS", "NASDAQ", "T-Mobile US, Inc.")).toBe("T-Mobile USA, Inc.");
    expect(covered("CHTR", "NASDAQ", "Charter Communications, Inc.")).toBe("CCO Holdings, LLC");
    expect(covered("GE", "NYSE", "GE Aerospace")).toBe("General Electric Company");
    expect(covered("F", "NYSE", "Ford Motor Company")).toBe("Ford Motor Company");
    expect(covered("F", "NYSE", "", { quoteName: "Ford Motor Co." })).toBe("Ford Motor Company");
    for (const [name, issuer] of [
      ["Bayer AG", "Bayer Aktiengesellschaft"], ["Sanofi SA", "SANOFI"], ["Enel SpA", "ENEL S.P.A."], ["Hannover Rück SE", "Hannover Rueck SE"],
      ["Telefonaktiebolaget LM Ericsson (publ)", "Telefonaktiebolaget L M Ericsson"], ["Nokia Corporation ADR", "Nokia Oyj"],
      ["The Travelers Companies, Inc.", "Travelers Cos Inc"], ["National Australia Bank Limited", "Natl Aust Bk Ltd"],
      ["América Móvil, S.A.B. de C.V.", "AMERICA MOVIL S A BURSATIL CAP VARIABLE"],
    ]) expect(covered("ABC", "XETRA", name!, { currency: "EUR" }), name).toBe(issuer!);
  });

  test("never takes a subsidiary, a namesake or another instrument for the company", () => {
    for (const [ticker, name] of [
      ["XYZ", "Block, Inc."], ["DD", "DuPont de Nemours, Inc."], ["DELL", "Dell Technologies Inc."], ["LIN", "Linde plc"], ["LIN", "Linde"],
      ["SPG", "Simon Property Group, Inc."], ["SPG", "Simon Property Group"], ["CAE", "CAE Inc."], ["PLTR", "Palantir Technologies Inc."],
    ]) expect(covered(ticker!, "NYSE", name!), name).toBeNull();
    expect(covered("PFIZER", "NSE", "Pfizer Limited", { currency: "INR" })).toBeNull();
    expect(covered("RIO", "LSE", "Rio Tinto plc", { currency: "GBP" })).toBeNull();
    // Sansiri in Bangkok shares Sirius XM's symbol, and a mapped company the tape has no level for stays uncovered.
    expect(covered("SIRI", "NASDAQ", "SiriusXM Holdings Inc.")).toBe("Sirius XM Radio LLC");
    expect(covered("SIRI", "SET", "Sansiri Public Company Limited", { currency: "THB" })).toBeNull();
    expect(covered("HTZ", "NASDAQ", "Hertz Global Holdings, Inc.")).toBeNull();
    for (const type of ["ETF", "IND", "CASH", "CRYPTO", "FUT", "BOND", "OPT"]) expect(covered("F", "NYSE", "Ford Motor Company", { type }), type).toBeNull();
    expect(cdsCoverageOf(null, null, levels)).toBeNull();
  });

  test("the Overview figure reads in bp, or in points for a name only an upfront places", () => {
    const at = (payload: CloudCdsLevelPayload) => buildOverviewCds(cdsCoverageOf(
      { metadata: { ticker: "CYH", exchange: "NYSE", name: "Community Health Systems, Inc.", currency: "USD", positions: [] } } as never, null, [payload]));
    const issuer = "Community Health Systems, Inc.";
    expect(at(level(issuer))).toEqual({
      label: "5Y CDS", value: "175bp", detail: ["-0.1bp 1W · 22 Dec", "-0.1bp 1W", "22 Dec"], link: { name: "CDS", tabId: "cds", templateId: "cds-pane" },
    });
    expect(at(level(issuer, { spreadBp: null, change1W: null, change1M: null, quote: "upfront", couponBp: 500, upfrontPts: 40.19, change1WPts: -0.5 })))
      .toMatchObject({ value: "40.2 pts", detail: ["-0.5 pts 1W · 22 Dec", "-0.5 pts 1W", "22 Dec"] });
    expect(at(level(issuer, { change1W: null }))?.detail).toEqual(["22 Dec"]);
  });

  test("only the free preview covers a company without a level; a full answer looks on to its quote's name", () => {
    const listing = { metadata: { ticker: "ABC", exchange: "NYSE", name: "Old Name Inc.", currency: "USD", positions: [] } } as never;
    const quoted = { quote: { name: "New Name Inc." } } as never;
    const list = [level("Old Name Inc.", { spreadBp: null }), level("New Name Inc.")];
    expect(cdsCoverageOf(listing, quoted, list)).toMatchObject({ issuer: "New Name Inc.", level: { spreadBp: 174.9 } });
    expect(cdsCoverageOf(listing, null, list)).toBeNull();
    expect(cdsCoverageOf(listing, quoted, list, true)).toEqual({ issuer: "Old Name Inc.", level: null });
  });
});

describe("the free preview of CDS", () => {
  const list = {
    source: "DTCC PPD", asOf: "2026-12-24T20:00:00Z", access: "preview" as const, trades: [], lockedRows: 124,
    issuers: [
      { issuer: "Stellantis N.V.", trades: 12, lastTradeAt: "2026-12-24T08:56:00Z",
        level: { issuer: "STELLANTIS NV", spreadBp: 426, date: "2026-12-24", change1W: null, change1M: null, quote: "spread" as const } },
      { issuer: "CSC Holdings, LLC", trades: 10, lastTradeAt: "2026-12-23T21:51:00Z",
        level: { issuer: "CSC Holdings LLC", spreadBp: null, date: "2026-12-23", change1W: null, change1M: null, quote: "upfront" as const, couponBp: 500, upfrontPts: 83.6 } },
      { issuer: "Oracle Corporation", trades: 9, lastTradeAt: "2026-12-23T18:00:00Z", level: null },
    ],
  };
  const ford = {
    source: "DTCC PPD", issuer: "Ford Motor Company", tenor: "5Y", currency: "USD", asOf: "2026-12-24T20:00:00Z", access: "preview" as const,
    historyStart: "2024-09-18", change1W: null, change1M: null, noLevelReason: null,
    points: [{ date: "2026-12-24", spreadBp: 174, prints: 0, reported: 0, maturity: "2031-12-20", kind: "settlement" as const }],
  };
  const client = {
    getCloudCds: async ({ issuer }: { issuer?: string }) => issuer ? { ...list, issuers: undefined, lockedRows: 3 } : list,
    getCloudCdsHistory: async () => ford,
    getCloudCdsLevels: async () => ({ source: "DTCC PPD", tenor: "5Y", asOf: null, access: "preview" as const,
      levels: [{ issuer: "Ford Motor Company", spreadBp: null, date: "2026-12-24", change1W: null }] }),
    searchInstruments: async () => [],
  };
  const report = (argument?: string) => cdsHeadless.load(
    { argument, options: {} } as never, { apiClient: client, signal: new AbortController().signal } as never);

  test("keeps the sample's levels under the names the tape traded, and reports what it leaves out", async () => {
    const { preview, trades } = await loadCdsActivity(null, async () => list);
    expect(trades).toEqual([]);
    expect(preview?.lockedRows).toBe(124);
    expect(preview?.issuers.map((row) => [row.issuer, row.trades, row.spread5yBp, row.upfrontPts])).toEqual([
      ["Stellantis N.V.", 12, 426, null], ["CSC Holdings, LLC", 10, null, 83.6], ["Oracle Corporation", 9, null, null],
    ]);
    const { sections, errors } = await report();
    expect(sections.map((section) => section.title)).toEqual(["Issuers"]);
    expect("columns" in sections[0]! && sections[0].columns?.map((column) => column.key)).not.toContain("change1W");
    expect(errors).toEqual([
      "Free shows 3 issuers with the latest 5Y level. Gloom Pro adds the other 124, the 1W and 1M moves, every trade and the daily levels.",
    ]);
  });

  test("one company's report is its latest level, with no empty table standing in for trades or history", async () => {
    const { sections, errors, metadata } = await report("Ford Motor Company");
    expect(sections.map((section) => section.title)).toEqual(["Ford Motor Company"]);
    expect(JSON.stringify(sections)).toContain("174");
    expect(JSON.stringify(sections)).not.toContain("change1W");
    expect(metadata).toMatchObject({ access: "preview", lockedTrades: 3 });
    expect(errors).toEqual([
      "Free shows the latest 5Y level of Ford Motor Company. Gloom Pro adds its 3 trades of the last 5 days and the 1W and 1M moves, with history from 18 Sep 2024.",
    ]);
  });

  test("a plan change never reads the other plan's levels or board, and a chart asks for Pro instead of drawing one day", async () => {
    const asked: string[] = [];
    let pro = false;
    const brazil = { id: "BR", name: "Brazil", currency: "BRL", date: "2026-12-24", maturity: "2031-12-20", level: 130, prints: 2, change1W: null, change1M: null, points: [] };
    setCloudApiFetchTransport(async (url) => {
      const path = new URL(String(url)).pathname;
      asked.push(path);
      const access = pro ? "full" : "preview";
      if (path.endsWith("/cds/levels")) return Response.json({ source: "DTCC PPD", tenor: "5Y", asOf: null, access, levels: [{ issuer: "Ford Motor Company", spreadBp: pro ? 174 : null, date: "2026-12-24", change1W: null }] });
      if (path.endsWith("/cds/history")) return Response.json(ford);
      if (path.endsWith("/credit/sovr")) return Response.json({ source: "DTCC PPD", asOf: null, tenor: "5Y", access, sovereigns: [{ ...brazil, change1M: pro ? 4 : null }] });
      return Response.json([]);
    });
    const signIn = (plan: "free" | "pro") => {
      pro = plan === "pro";
      apiClient.setSessionToken("token");
      apiClient.restoreCachedUser({ ...verifiedUser, plan });
    };
    try {
      for (const plan of ["pro", "free", "pro"] as const) {
        signIn(plan);
        const { levels: [covered], preview } = await loadCdsLevels();
        expect([covered?.spreadBp, preview], plan).toEqual(plan === "pro" ? [174, false] : [null, true]);
        expect((await loadSovrBoard()).payload.sovereigns[0]?.change1M, plan).toBe(plan === "pro" ? 4 : null);
      }
      // Each plan read its own once; going back to Pro reuses Pro's.
      expect(asked.filter((path) => path.endsWith("/cds/levels"))).toHaveLength(2);
      signIn("free");
      await expect(SINGLE_NAME_CDS_SERIES[0]!.load!({ ticker: "Ford Motor Company" } as never)).rejects.toThrow("CDS history requires Gloom Pro.");
    } finally {
      setCloudApiFetchTransport(null);
      apiClient.restoreCachedUser(null);
      apiClient.setSessionToken(null);
    }
  });
});

test("TRACE asks the tape's own spelling of an issuer (CSC Holdings prints as CSC HLDGS) and reads OPTU as the CSC Holdings CDS reads", async () => {
  // `fn TRACE "CSC Holdings"` and `fn TRACE OPTU` found no prints while `fn TRACE "CSC HLDGS"` listed 26 issues.
  const csc = { issuerName: "CSC HLDGS LLC", cusip: "126307BD8", issueSymbolIdentifier: "CVC5040455", couponRate: 4.625,
    maturityDate: "2030-12-01", lastSalePrice: 14.938, lastSaleYield: 70.21, priceChangeNumber: 0.563, lastTradeDate: "2026-11-25", traceGradeCode: "H" };
  const asked: string[] = [];
  setHttpFetchTransport(async (_url, init) => {
    if (init?.method !== "POST") return new Response("", { headers: { "set-cookie": "XSRF-TOKEN=token; Path=/" } });
    const filters = (JSON.parse(String(init.body)) as { compareFilters: Array<{ fieldName: string; compareType: string; fieldValue: string | null }> }).compareFilters;
    const name = filters.find((filter) => filter.fieldName === "issuerName")?.fieldValue ?? null;
    if (name) asked.push(name);
    const rows = name && csc.issuerName.startsWith(name) && filters.some((filter) => filter.fieldName === "maturityDate" && filter.fieldValue) ? [csc] : [];
    return Response.json({ returnBody: { data: JSON.stringify(rows) } });
  });
  try {
    const typed = await fetchBondTape("CSC Holdings", { today: "2026-11-30" });
    expect(typed.bonds.map((bond) => bond.cusip)).toEqual(["126307BD8"]);
    expect([...new Set(asked)]).toEqual(["CSC HOLDINGS", "CSC HLDGS"]);
    asked.length = 0;
    const ticker = await fetchBondTape("OPTU", { today: "2026-11-30", companyName: async () => "Optimum Communications, Inc." });
    expect(ticker.bonds.map((bond) => bond.cusip)).toEqual(["126307BD8"]);
    expect(issuerFallbackText(ticker.query!, ticker.issuer!)).toBe("Showing the bonds of CSC Holdings, LLC, which issues OPTU's debt.");
    // The company its quote names is not asked once its debt issuer's bonds answer.
    expect(asked).not.toContain("OPTIMUM COMMUNICATIONS");
  } finally {
    setHttpFetchTransport(null);
  }
});

const inBp = { quote: "spread", couponBp: null, upfrontPts: null, change1WPts: null, change1MPts: null } as const;

function level(date: string, spreadBp: number): CloudCdsHistoryPointPayload {
  return { date, spreadBp, prints: 5, reported: 1, maturity: "2031-12-20" };
}

describe("5Y spread chart", () => {
  test("breaks the line across three weeks without a level", () => {
    const points = spreadChartPoints([
      { date: "2026-06-01", value: 157 },
      { date: "2026-06-19", value: 158 },
      { date: "2026-07-13", value: 187 },
    ]);
    expect(points.map((point) => [point.date.toISOString().slice(0, 10), point.value])).toEqual([
      ["2026-06-01", 157],
      ["2026-06-19", 158],
      ["2026-06-20", null],
      ["2026-07-13", 187],
    ]);
  });

  test("sums up the latest level, its 1W and 1M moves, and the charted range", () => {
    const line = (points: CloudCdsHistoryPointPayload[], change1W: number | null = null, change1M: number | null = null) => (
      { points, change1W, change1M, ...inBp }
    );
    expect(spreadFigures(line([]))).toEqual([]);
    // The moves are the server's, chained through the Sep 20 roll: the level a month back is the Jun contract's.
    expect(spreadSummary(line([{ ...level("2026-08-24", 222.2), maturity: "2031-06-20" }, level("2026-09-25", 234.9)], 4.04, 12.7)))
      .toEqual({
        unit: "bp",
        level: 234.9,
        spreadBp: 234.9,
        date: "2026-09-25",
        settlement: false,
        couponBp: null,
        change1w: 4.04,
        change1m: 12.7,
        range: { low: 222.2, high: 234.9, since: "2026-08-24" },
      });
    // Moves as the index board prints them, to a tenth of a basis point; the level and range in whole ones.
    expect(spreadFigures(line([
      level("2026-07-24", 214.6),
      level("2026-08-24", 222),
      level("2026-09-11", 181),
      level("2026-09-25", 235),
    ], -0.04, 13))).toEqual([
      { id: "spread", label: "5Y spread", value: "235bp", detail: "25 Sep 2026" },
      { id: "1w", label: "1W", value: "0.0bp" },
      { id: "1m", label: "1M", value: "+13.0bp" },
      { id: "range", label: "Range", value: "181 to 235bp", detail: "since 24 Jul 2026" },
    ]);
    // A day without enough trades stands on its settlement price, and the level says so beside its date.
    expect(spreadFigures(line([level("2026-09-24", 233), { ...level("2026-09-25", 235), prints: 0, kind: "settlement" }]))[0]?.detail)
      .toBe("25 Sep 2026 · settlement");
    // Without a comparable level the move is left out, not shown as zero.
    expect(spreadFigures(line([level("2026-06-01", 72.5), level("2026-09-25", 60)])).map((item) => item.id))
      .toEqual(["spread", "range"]);
    // Below 100bp the range keeps the level's precision, so the level never falls outside it.
    expect(spreadFigures(line([level("2026-09-01", 52.1), level("2026-09-10", 44), level("2026-09-25", 38.6)]))
      .find((item) => item.id === "range")?.value).toBe("38.6 to 52.1bp");
  });

  test("past 2,000bp heads, charts and ranges the line in points upfront on its coupon", () => {
    // Virgin Media Finance on 2026-10-15: 18,654bp reads 57.65 points on the 500bp coupon.
    const virgin = {
      points: [
        { ...level("2026-09-15", 1236), upfrontPts: 21.55 },
        // A day the server could not convert is left out of the points.
        level("2026-09-16", 1240),
        { ...level("2026-10-15", 18654.4), upfrontPts: 57.65 },
      ],
      change1W: 15266.3,
      change1M: 17418.4,
      quote: "upfront" as const,
      couponBp: 500,
      upfrontPts: 57.65,
      change1WPts: 10.9,
      change1MPts: 36.1,
    };
    expect(quotedPoints(virgin)).toEqual([{ date: "2026-09-15", value: 21.55 }, { date: "2026-10-15", value: 57.65 }]);
    expect(spreadSummary(virgin)).toEqual({
      unit: "pts",
      level: 57.65,
      spreadBp: 18654.4,
      date: "2026-10-15",
      settlement: false,
      couponBp: 500,
      change1w: 10.9,
      change1m: 36.1,
      range: { low: 21.55, high: 57.65, since: "2026-09-15" },
    });
    expect(spreadFigures(virgin)).toEqual([
      { id: "spread", label: "5Y upfront", value: "57.6 pts", detail: "15 Oct 2026 · 500bp coupon" },
      { id: "1w", label: "1W", value: "+10.9 pts" },
      { id: "1m", label: "1M", value: "+36.1 pts" },
      { id: "range", label: "Range", value: "21.6 to 57.6 pts", detail: "since 15 Sep 2026" },
    ]);
    expect([formatPoints(58.2), formatPointsMove(-0.04), formatPointsMove(null)]).toEqual(["58.2 pts", "0.0 pts", MISSING_VALUE]);
  });

  test("a level well before the name's newest print is flagged stale with the print, never headlined as current", () => {
    // `fn CDS "CSC Holdings LLC"` on 30 Nov 2026: the line stopped at 39.7 points on 11 Sep 2025, and the 5Y
    // contract printed 83.9 points, its coupon blank, on 25 Nov 2026.
    const csc = {
      points: [
        { ...level("2025-09-10", 2595), maturity: "2030-06-20", upfrontPts: 39.1 },
        { ...level("2025-09-11", 2669), maturity: "2030-06-20", upfrontPts: 39.7 },
      ],
      change1W: null, change1M: null, quote: "upfront" as const, couponBp: 500, upfrontPts: 39.7, change1WPts: null, change1MPts: null,
    };
    const trades = normalizeCdsTrades([payload({
      disseminationId: "csc", issuerName: "CSC Holdings LLC", upiUnderlierName: "CSC HOLDINGS, LLC",
      executionTimestamp: "2026-11-25T14:08:28Z", eventTimestamp: "2026-11-25T14:08:28Z",
      maturityDate: "2031-12-20", fixedRate: null, reportedSpread: 0.0083875, spreadNotation: "3",
      upfrontAmount: 1_659_167, notionalAmount: 2_000_000,
    })]);
    expect(newerPrintThanLevel(spreadSummary(csc), trades)).toEqual({
      at: Date.parse("2026-11-25T14:08:28Z"), date: "2026-11-25", maturity: "2031-12-20", value: 83.875, unit: "pts", days: 440,
    });
    const headline = spreadFigures(csc, trades)[0]!;
    expect(headline.tone).toBe("warning");
    expect(headline.detail).toBe("11 Sep 2025 · stale · 500bp coupon");
    expect(headline.detailVariants?.[0]).toBe("11 Sep 2025 · stale: 440 days before the newest print, 83.9 pts on 25 Nov 2026");
    // A print within the days a level may trail it says nothing.
    expect(newerPrintThanLevel({ date: "2026-11-21", unit: "pts" }, trades)).toBeNull();
  });

  test("a distressed line runs on in points past what any spread prices, its days without a spread kept by their points", async () => {
    // `/cloud/credit/cds/history?issuer=CSC Holdings LLC&upfrontDays=1` on 1 Dec 2026 (its last days): from May 2026 the
    // prints are past what a spread prices at 40% recovery, or key the points with the coupon blank.
    const answer = {
      source: "DTCC PPD", issuer: "CSC Holdings LLC", tenor: "5Y", currency: "USD", asOf: "2026-11-30T23:39:33.000Z",
      quote: "upfront" as const, couponBp: 500, upfrontPts: 82.96, change1W: null, change1M: null, change1WPts: 4.8, change1MPts: 7,
      noLevelReason: null,
      points: [
        { date: "2025-09-11", spreadBp: 2669.3, prints: 2, reported: 0, maturity: "2030-06-20", kind: "traded" as const, upfrontPts: 39.71 },
        { date: "2026-05-04", spreadBp: 9134, prints: 1, reported: 0, maturity: "2031-06-20", kind: "traded" as const, upfrontPts: 54.74 },
        { date: "2026-11-20", spreadBp: null, prints: 2, reported: 0, maturity: "2031-12-20", kind: "traded" as const, upfrontPts: 80.15 },
        { date: "2026-11-25", spreadBp: null, prints: 1, reported: 0, maturity: "2031-12-20", kind: "traded" as const, upfrontPts: 82.96 },
      ],
    };
    expect(cloudCdsHistoryPath({ issuer: "CSC Holdings LLC", days: 730 })).toBe("/cloud/credit/cds/history?issuer=CSC+Holdings+LLC&days=730&upfrontDays=1");
    // The board asks for the same days, so it lists CSC on the day its line ends.
    expect(cloudCdsLevelsPath()).toBe("/cloud/credit/cds/levels?upfrontDays=1");
    const line = await loadCdsSpreadHistory("CSC Holdings LLC", async () => answer);
    expect(line.points.map((point) => point.date)).toEqual(["2025-09-11", "2026-05-04", "2026-11-20", "2026-11-25"]);
    expect(spreadSummary(line)).toMatchObject({
      unit: "pts", level: 82.96, date: "2026-11-25", spreadBp: null, couponBp: 500, change1w: 4.8, change1m: 7,
      range: { low: 39.71, high: 82.96, since: "2025-09-11" },
    });
    // In bp, only the days with a spread.
    expect(spreadPoints(line.points)).toEqual([{ date: "2025-09-11", value: 2669.3 }, { date: "2026-05-04", value: 9134 }]);
    // A line quoted in spread keeps no day without one.
    const spread = await loadCdsSpreadHistory("CSC Holdings LLC", async () => ({ ...answer, quote: "spread" as const, upfrontPts: null }));
    expect(spread.points.map((point) => point.date)).toEqual(["2025-09-11", "2026-05-04"]);
  });

  test("a line's last day after every print dates the view as what it is, not as a trade", () => {
    // `shot CDS GT`: the last prints were on 25 Nov 2026, the line ended on the 27th at the settlement price.
    const trades = normalizeCdsTrades([payload({
      disseminationId: "gt", issuerName: "The Goodyear Tire & Rubber Company",
      executionTimestamp: "2026-11-25T16:12:00Z", eventTimestamp: "2026-11-25T16:12:00Z",
    })]);
    const points = [level("2026-11-25", 1021), { ...level("2026-11-27", 1013), prints: 0, kind: "settlement" as const }];
    const lastTrade = lastTradeOf(trades, points);
    expect(lastTrade).toBe("2026-11-27");
    expect(cdsObservationOf(lastTrade, points)).toBe("settlement");
    expect(cdsObservationOf(lastTradeOf(trades, points.slice(0, 1)), points.slice(0, 1))).toBe("last trade");
  });

  test("says why there is no level only for the cause the server names", () => {
    expect(noLevelMessage("upfront-side-unknown", null))
      .toBe("5Y level not derivable: DTCC prints carry upfront without payer side");
    expect(noLevelMessage("upfront-side-unknown", "2025-10-17"))
      .toBe("5Y level not derivable after 2025-10-17: DTCC prints carry upfront without payer side");
    expect(noLevelMessage(null, "2025-10-17")).toBeNull();
  });
});

describe("CDX board changes and Level column metadata", () => {
  test("recomputes stale server changeDate moves against the displayed level and prior session, and documents settlement prints accurately", () => {
    const day = cdxDay({
      id: "CMBX.BBB-",
      name: "CMBX BBB- 2058",
      quote: "price",
      currency: "USD",
      couponBp: 300,
      date: "2026-12-08",
      maturity: "2058-12-17",
      level: 88.094,
      prints: 6,
      kind: "traded",
      partial: true,
      lastPrintAt: "2026-12-08T23:38:00Z",
      changeDate: "2026-12-01",
      change1D: 0.781,
      change1W: 0.531,
      change1M: -0.5,
      points: [
        { date: "2026-11-05", level: 90.125, prints: 4, maturity: "2058-12-17", kind: "traded" },
        { date: "2026-11-25", level: 87.688, prints: 2, maturity: "2058-12-17", kind: "traded" },
        { date: "2026-12-01", level: 88.469, prints: 2, maturity: "2058-12-17", kind: "traded" },
        { date: "2026-12-08", level: 88.094, prints: 6, maturity: "2058-12-17", kind: "traded" },
      ],
    });
    expect(day).toMatchObject({
      partial: true,
      changeDate: "2026-12-08",
      change1D: null,
      change1W: -0.375,
      change1M: -2.031,
    });

    const kinds = levelKinds([{ kind: "settlement" as const, prints: 278 }], (item) => item.kind);
    expect(kinds.columns[0]?.description).not.toContain("its prints are 0");
    expect(kinds.columns[0]?.description).toContain("prints still counts the day's reported trades");

    // Exact prior-session date for Monday 1D: ignore Sunday-dated prints and leave 1D blank when Friday is absent.
    const mondayWithSunday = cdxDay({
      id: "IG",
      name: "CDX NA IG",
      quote: "spread",
      currency: "USD",
      couponBp: 100,
      date: "2026-12-07",
      maturity: "2031-12-20",
      level: 60.5,
      prints: 210,
      kind: "traded",
      change1D: null,
      change1W: null,
      points: [
        { date: "2026-12-04", level: 60.0, prints: 200, maturity: "2031-12-20", kind: "settlement" },
        { date: "2026-12-06", level: 61.0, prints: 3, maturity: "2031-12-20", kind: "traded" },
        { date: "2026-12-07", level: 60.5, prints: 210, maturity: "2031-12-20", kind: "traded" },
      ],
    });
    expect(mondayWithSunday.change1D).toBe(0.5);

    const mondayNoFriday = cdxDay({
      id: "HY",
      name: "CDX NA HY",
      quote: "price",
      currency: "USD",
      couponBp: 500,
      date: "2026-12-07",
      maturity: "2031-12-20",
      level: 106.4,
      prints: 120,
      kind: "traded",
      change1D: null,
      change1W: null,
      points: [
        { date: "2026-12-06", level: 106.0, prints: 2, maturity: "2031-12-20", kind: "traded" },
        { date: "2026-12-07", level: 106.4, prints: 120, maturity: "2031-12-20", kind: "traded" },
      ],
    });
    expect(mondayNoFriday.change1D).toBeNull();
  });
});
