import { describe, expect, test } from "bun:test";
import type { EarningsCalendarQuery, EarningsCalendarReport } from "../../../../api-client/earnings";
import type { SupplyChainPayload, SupplyEntity, SupplyRole, SupplyRow } from "../../../../api-client/supply-chain";
import type { GraphPayload } from "../../../../api-client/supply-chain-graph";
import { loadRipple } from "./client";
import { projectRipple, projectSecondHop, rippleCompanyListings, rippleListing } from "./model";

const entity = (id: string, ticker: string | null, exchange: string | null, extra: Partial<SupplyEntity> = {}): SupplyEntity =>
  ({ id, name: `${ticker ?? "Customer A"} Inc`, ticker, exchange, country: null, kind: "listed", identifiers: {}, anonymous: !ticker, aggregate: false, ...extra });
const NVDA = entity("1", "NVDA", "NASDAQ");
/** A row naming `counterparty` in `role`; a share only where `pct` is given, of the reporter's revenue unless `pctBasis` says otherwise. */
const row = (counterparty: SupplyEntity, role: SupplyRole, pct: number | null = null, extra: Partial<SupplyRow> = {}): SupplyRow => ({
  id: `${counterparty.id}:${role}:${pct}`, counterparty, reportingEntity: NVDA, role, direction: role === "supplier" ? "in" : "out",
  pctOfRevenue: pct, pctScope: null, pctBasis: pct == null ? null : "revenue", usd: null, usdBasis: null, period: "2026-07-26", fiscalYear: "2027",
  sourceKind: "filing_text", form: "10-Q", filedDate: "2026-08-26", asOf: "2026-08-26", confidence: 0.9, quote: "q", quoteLanguage: null,
  quoteMatchMode: null, filingUrl: "https://www.sec.gov/x", accession: null, ...extra,
});
const chain = (holding: SupplyEntity, says: SupplyRow[], names: SupplyRow[] = []): SupplyChainPayload =>
  ({ symbol: holding.ticker!, entity: holding, says, names, truncated: false, access: "full" } as SupplyChainPayload);
const report = (symbol: string, date: string, listings?: string[]): EarningsCalendarReport =>
  ({ symbol, name: `${symbol} report`, date, timing: "amc", averageMove: 0.05, averageReports: 8, ...(listings ? { listings } : {}) } as EarningsCalendarReport);
const columns = (rows: ReturnType<typeof projectRipple>) => rows.map((entry) => [entry.company, entry.link, entry.pctOfRevenue, entry.revenueOf, entry.date]);

describe("earnings ripple direct links", () => {
  test("listings are matched with their venue, never as a bare code", () => {
    expect([rippleListing("NVDA"), rippleListing("nvda", "NASDAQ"), rippleListing("AMVOY", "OTC"), rippleListing("700:HKEX"), rippleListing("0700.HK"),
      rippleListing("700", "HKEX"), rippleListing("2330", "TWSE"), rippleListing("2317", null), rippleListing(null, "NYSE")])
      .toEqual(["NVDA", "NVDA", "AMVOY", "0700:HKEX", "0700:HKEX", "0700:HKEX", "2330:TWSE", null, null]);
  });

  test("lists every listed customer, supplier and partner that reports, with or without a revenue share", () => {
    const rows = projectRipple(new Map([["NVDA", chain(NVDA, [
      row(entity("5", "AMZN", "NASDAQ"), "customer"),
      row(entity("9", "MU", "NASDAQ"), "supplier"),
      row(entity("6", "META", "NASDAQ"), "partner"),
      row(entity("12", "AMD", "NASDAQ"), "competitor"),
      row(entity("19", "INTC", "NASDAQ"), "investee"),
      row(entity("a", null, null), "customer", 16),
      row(entity("b", "EMEA", null, { aggregate: true }), "customer", 30),
    ], [
      // The supplier's filing: the share is of its own revenue.
      row(entity("930", "FORM", "NASDAQ"), "supplier", 12.8, { reportingEntity: entity("930", "FORM", "NASDAQ") }),
    ])]]), ["AMZN", "MU", "META", "AMD", "INTC", "FORM", "EMEA"].map((symbol) => report(symbol, "2026-12-10")).concat(report("NVDA", "2027-02-25")));
    // Same day: a disclosed share first, then customers, suppliers and partners.
    expect(columns(rows)).toEqual([
      ["FORM", "supplier", 12.8, "FORM", "2026-12-10"], ["AMZN", "customer", null, null, "2026-12-10"],
      ["MU", "supplier", null, null, "2026-12-10"], ["META", "partner", null, null, "2026-12-10"],
    ]);
  });

  test("a listing abroad shows where the calendar dates its own report, under any line of its company", () => {
    const chains = new Map([["NVDA", chain(NVDA, [], [
      row(entity("106180", "700", "HKEX"), "customer"),
      row(entity("40", "0939", "HKEX"), "partner"),
      row(entity("8010", "2317", "TWSE"), "supplier"),
    ])]]);
    expect(rippleCompanyListings(chains).sort()).toEqual(["0700:HKEX", "0939:HKEX", "2317:TWSE"]);
    const rows = projectRipple(chains, [report("0700:HKEX", "2026-12-03"), report("601939:SSE", "2026-12-04", ["601939:SSE", "0939:HKEX"])]);
    expect(columns(rows)).toEqual([["0700:HKEX", "customer", null, null, "2026-12-03"], ["0939:HKEX", "partner", null, null, "2026-12-04"]]);
  });

  test("a bare code or another venue's same code never dates a listing", () => {
    const chains = new Map([["NVDA", chain(NVDA, [row(entity("8010", "2317", "TWSE"), "supplier"), row(entity("77", "2317", null), "supplier")])]]);
    expect(rippleCompanyListings(chains)).toEqual(["2317:TWSE"]);
    expect(projectRipple(chains, [report("2317", "2026-12-03"), report("2317:HKEX", "2026-12-04", ["2317:HKEX"])])).toEqual([]);
  });

  test("one row per company: roles, sources and duplicate ids merge, and the holding's own lines stay out", () => {
    const TSM = entity("6908", "TSM", "NYSE");
    const rows = projectRipple(new Map([["NVDA", chain(NVDA, [
      row(entity("9", "MU", "NASDAQ"), "partner"),
      row(entity("9", "MU", "NASDAQ"), "supplier"),
      // The same issuer filed under a second id.
      row(entity("9001", "MU", "NASDAQ"), "supplier", 8, { period: "2026-08-28", reportingEntity: entity("9001", "MU", "NASDAQ") }),
      // Two lines of one company that the calendar dates by one report.
      row(entity("40", "0939", "HKEX"), "customer"),
      row(entity("41", "601939", "SSE"), "partner"),
      // The holding under another listing.
      row(entity("1", "NVD", "XETRA"), "partner"),
      // TSMC's New York line is the 2330:TWSE holding itself.
    ])], ["2330:TWSE", chain(entity("6908", "2330", "TWSE"), [], [row(TSM, "customer"), row(NVDA, "customer")])]]),
    [report("MU", "2026-12-17"), report("TSM", "2027-01-15"), report("NVD:XETRA", "2026-12-01"), report("NVDA", "2026-12-20"),
      report("601939:SSE", "2026-12-04", ["601939:SSE", "0939:HKEX"])]);
    expect(rows.map((entry) => [entry.holding, entry.company, entry.link, entry.pctOfRevenue, entry.holdingDate])).toEqual([
      ["NVDA", "601939:SSE", "customer", null, "2026-12-20"], ["NVDA", "MU", "supplier", 8, "2026-12-20"], ["2330:TWSE", "NVDA", "customer", null, null],
    ]);
  });

  test("a share whose year was never recorded is older than any dated one and reads as its quarter alone", () => {
    const MU = entity("9", "MU", "NASDAQ");
    const call = row(MU, "supplier", 12, { period: "null-Q4", sourceKind: "call", reportingEntity: MU });
    const shares = (rows: SupplyRow[]) => projectRipple(new Map([["NVDA", chain(NVDA, rows)]]), [report("MU", "2026-12-17")])
      .map((entry) => [entry.pctOfRevenue, entry.period]);
    expect(shares([call, row(MU, "supplier", 8, { period: "2026-08-28", reportingEntity: MU })])).toEqual([[8, "2026-08-28"]]);
    expect(shares([call])).toEqual([[12, "Q4"]]);
  });

  test("two hops leave out every company one hop away, by listing and by its company's report", () => {
    const nodes = [NVDA, entity("6908", "TSM", "NYSE"), entity("57", "KLAC", "NASDAQ"), entity("6", "META", "NASDAQ"), entity("41", "601939", "SSE")];
    const link = (from: string, to: string) => ({ id: `${from}>${to}`, from, to, relationship: "commerce", primaryEvidenceId: "e", confidence: 0.9, weight: 0.5,
      evidence: [{ id: "e", reporter: NVDA, pctOfRevenue: null, pctBasis: null, pctScope: null }] });
    const reach = (ids: string[]) => {
      const path = { id: ids.join("|"), nodeIds: ids, linkIds: ids.slice(1).map((id, index) => `${ids[index]}>${id}`), hops: ids.length - 1, score: 0.5, confidence: 0.8, exposure: null };
      return { entityId: ids.at(-1)!, direction: "upstream", hops: ids.length - 1, bestPath: path, shortestPath: path };
    };
    const graph = { symbol: "NVDA", entity: NVDA, nodes, links: [link("1", "6908"), link("6908", "57"), link("6908", "6"), link("6908", "41")], access: "full",
      upstream: [reach(["1", "6908"]), reach(["1", "6908", "57"]), reach(["1", "6908", "6"]), reach(["1", "6908", "41"])], downstream: [], related: [], paths: [] } as unknown as GraphPayload;
    // META is a direct partner; 0939:HKEX is a direct customer whose company also lists 601939:SSE.
    const chains = new Map([["NVDA", chain(NVDA, [row(entity("6", "META", "NASDAQ"), "partner"), row(entity("40", "0939", "HKEX"), "customer")])]]);
    const rows = projectSecondHop(chains, new Map([["NVDA", graph]]),
      [report("KLAC", "2027-01-20"), report("META", "2027-01-28"), report("601939:SSE", "2026-12-04", ["601939:SSE", "0939:HKEX"])]);
    expect(rows.map((entry) => [entry.company, entry.via, entry.link])).toEqual([["KLAC", "TSM", "supplier"]]);
  });

  test("the calendar is asked for markets abroad only when a listing abroad is named", async () => {
    const queries: EarningsCalendarQuery[] = [];
    const chains: Record<string, SupplyChainPayload> = {
      AAPL: chain(entity("2", "AAPL", "NASDAQ"), [], [row(entity("1277", "CRUS", "NASDAQ"), "supplier", 91)]),
      "0700:HKEX": chain(entity("106180", "0700", "HKEX"), [], [row(entity("277", "SE", "NYSE"), "customer")]),
    };
    const sources = { supplyChain: async (symbol: string) => chains[symbol]!,
      calendar: async (query: EarningsCalendarQuery) => { queries.push(query); return { asOf: "2026-11-30", from: query.from, to: query.to, reports: [] }; } };
    await loadRipple(["AAPL"], sources, new Date("2026-11-30T15:00:00Z"));
    await loadRipple(["0700:HKEX"], sources, new Date("2026-11-30T15:00:00Z"));
    expect(queries.map((query) => [query.symbols, query.markets])).toEqual([[["AAPL", "CRUS"], undefined], [["0700:HKEX", "SE"], "all"]]);
  });
});
