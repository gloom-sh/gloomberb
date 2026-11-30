import { describe, expect, test } from "bun:test";
import type { SupplyEntity, SupplyEvidenceItem, SupplyRow } from "../../../api-client/supply-chain";
import { flowBands, mergeCompanyRows, supplyRoleCounts } from "./model";
import { supplyOptions } from "./trust";

const ZERO = { customer: 0, supplier: 0, partner: 0, competitor: 0, investee: 0 };
const FILING = "https://www.sec.gov/Archives/edgar/data/1375365/000137536526000022/smci-20260630.htm";

function entity(id: string, name: string, ticker: string | null = null, extra: Partial<SupplyEntity> = {}): SupplyEntity {
  return { id, name, ticker, exchange: ticker ? "NASDAQ" : null, country: null, kind: ticker ? "listed" : "private", identifiers: {}, anonymous: false, aggregate: false, ...extra };
}

const SMCI = entity("498", "Super Micro Computer, Inc.", "SMCI");

function row(id: string, counterparty: SupplyEntity, extra: Partial<SupplyRow> = {}): SupplyRow {
  return {
    id, counterparty, reportingEntity: SMCI, role: "competitor", direction: "mutual",
    pctOfRevenue: null, pctScope: null, pctBasis: null, usd: null, usdBasis: null,
    period: "2026-06-30", fiscalYear: "2026", sourceKind: "filing_text", form: "10-K", filedDate: "2026-08-31",
    asOf: "2026-06-30", confidence: 0.99, quote: `Passage ${id} names ${counterparty.name}.`, quoteLanguage: "en",
    quoteMatchMode: "exact", filingUrl: FILING, accession: "0001375365-26-000022", tier: 1, claimType: "disclosed",
    ...extra,
  };
}

function evidence(id: string, quote: string): SupplyEvidenceItem {
  return {
    id, tier: 1, claimType: "disclosed", url: FILING, title: "Super Micro Computer, Inc. 10-K 2026-08-31",
    publisher: "Super Micro Computer, Inc.", publishedAt: "2026-08-31T00:00:00.000Z", fetchedAt: "2026-09-01T00:00:00.000Z",
    quote, quoteRights: "short", textOrigin: "publisher_text", quoteLanguage: "en", englishGloss: null,
    originKey: "company:498", confidence: 0.99, status: "active", valueKind: null, value: null, valueUnit: null, currency: null,
  };
}

describe("one row per company and role", () => {
  // The SMCI 10-K names Cisco in two passages: one row from the core table, one from the extractor,
  // and a third filed under another entity id, unlisted, by its legal name.
  const core = row("36766", entity("23", "CISCO SYSTEMS, INC.", "CSCO"));
  const extracted = row("l2:244", entity("23", "CISCO SYSTEMS, INC.", "CSCO"), {
    evidence: [evidence("322", "Our principal competitors include Cisco, Dell and HPE."), evidence("310", "Our principal competitors include Cisco, Dell and HPE.")],
  });
  const otherId = row("l2:901", entity("9001", "Cisco Systems Inc"), { quote: "Cisco sells servers too." });
  const dell = row("36767", entity("24", "Dell Technologies Inc.", "DELL"));

  test("merges an issuer's rows under two entity ids and keeps every disclosure", () => {
    const merged = mergeCompanyRows([core, dell, extracted, otherId]);
    expect(merged.map((entry) => entry.counterparty.name)).toEqual(["CISCO SYSTEMS, INC.", "Dell Technologies Inc."]);
    const cisco = merged[0]!;
    // The listed row with the most evidence speaks for the company.
    expect(cisco.id).toBe("l2:244");
    const quotes = cisco.evidence!.map((item) => item.quote);
    // The two items quoting one passage are one; the rows sent without evidence come as their own passages.
    expect(quotes).toEqual([
      "Our principal competitors include Cisco, Dell and HPE.",
      "Passage 36766 names CISCO SYSTEMS, INC..",
      "Cisco sells servers too.",
    ]);
    expect(cisco.evidence!.find((item) => item.id === "row:36766")).toMatchObject({ url: FILING, tier: 1 });
  });

  test("keeps roles, undisclosed customers and unconfirmed leads apart", () => {
    const customer = row("c1", entity("23", "CISCO SYSTEMS, INC.", "CSCO"), { role: "customer", direction: "out" });
    const lead = row("lead", entity("23", "CISCO SYSTEMS, INC.", "CSCO"), { leadStatus: "lead" });
    const anonymousA = row("a1", entity("x1", "Customer A", null, { anonymous: true }), { role: "customer", direction: "out" });
    const anonymousB = row("a2", entity("x2", "Customer A", null, { anonymous: true }), { role: "customer", direction: "out" });
    expect(mergeCompanyRows([core, customer, lead, anonymousA, anonymousB, extracted]).map((entry) => entry.id))
      .toEqual(["l2:244", "c1", "lead", "a1", "a2"]);
  });

  test("counts companies, not rows, in the header and the flow", () => {
    const rows = [core, extracted, otherId, dell];
    const data = { says: rows, names: [], counts: { says: { ...ZERO, competitor: 4 }, names: ZERO } };
    const competitors = supplyRoleCounts(data, ["says"], supplyOptions()).find((count) => count.role === "competitor");
    expect(competitors?.counterparties).toBe(2);
    expect(flowBands(rows, 10).related.map((node) => node.row?.counterparty.ticker).sort()).toEqual(["CSCO", "DELL"]);
  });
});
