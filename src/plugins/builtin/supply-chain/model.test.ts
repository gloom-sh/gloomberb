import { describe, expect, test } from "bun:test";
import type { SupplyEntity, SupplyEvidenceItem, SupplyRow } from "../../../api-client/supply-chain";
import { DEFAULT_GRAPH_OPTIONS, type GraphEvidence, type GraphPath, type GraphPayload } from "../../../api-client/supply-chain-graph";
import { validateGraph } from "./graph-client";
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

  test("shows two cuts of one passage as one line of evidence", () => {
    // The core table keeps the paragraph up to the list, the extractor the sentence from the list on.
    const paragraph = row("36766", entity("23", "CISCO SYSTEMS, INC.", "CSCO"), {
      quote: "In recent years, we have experienced increased competition from ODMs. We believe our principal competitors include: • global technology vendors, such as Cisco, Dell, Hewlett-Packard Enterprise, and Lenovo;",
    });
    const sentence = row("l2:244", entity("23", "CISCO SYSTEMS, INC.", "CSCO"), {
      evidence: [evidence("322", "We believe our principal competitors include: • global technology vendors, such as Cisco, Dell, Hewlett-Packard Enterprise, and Lenovo; and • ODMs, such as Foxconn.")],
    });
    const other = row("36770", entity("23", "CISCO SYSTEMS, INC.", "CSCO"), { quote: "Cisco also resells our servers." });
    expect(mergeCompanyRows([paragraph, sentence, other])[0]!.evidence!.map((item) => item.id)).toEqual(["322", "row:36770"]);
  });
});

describe("one company under its name variants", () => {
  const customer = (id: string, counterparty: SupplyEntity, extra: Partial<SupplyRow> = {}) => row(id, counterparty, { role: "customer", direction: "out", ...extra });
  const names = (rows: SupplyRow[]) => mergeCompanyRows(rows).map((entry) => entry.counterparty.name);

  test("reads a short name as the one listed company whose name it opens", () => {
    // WMG's 10-K names Tencent Music Entertainment Group, listed, and in another passage "Tencent Music".
    const listed = customer("93441", entity("813", "Tencent Music Entertainment Group", "TME", { exchange: "NYSE" }));
    const short = customer("93444", entity("1801294", "Tencent Music"));
    // "Fidelity" opens two companies' names, so it is neither; a listed name opening an unlisted one is another company.
    const fidelity = customer("f1", entity("8828", "Fidelity"));
    const fis = customer("f2", entity("1136893", "Fidelity National Information Services, Inc.", "FIS", { exchange: "NYSE" }));
    const investments = customer("f3", entity("280178", "Fidelity Investments"));
    const cactus = customer("c1", entity("1515", "Cactus, Inc.", "WHD", { exchange: "NYSE" }));
    const drilling = customer("c2", entity("488031", "Cactus Drilling Co."));
    const merged = mergeCompanyRows([listed, short, fidelity, fis, investments, cactus, drilling]);
    expect(merged.map((entry) => entry.counterparty.name)).toEqual([
      "Tencent Music Entertainment Group", "Fidelity", "Fidelity National Information Services, Inc.", "Fidelity Investments", "Cactus, Inc.", "Cactus Drilling Co.",
    ]);
    expect(merged[0]!.evidence!.map((item) => item.id)).toEqual(["row:93441", "row:93444"]);
  });

  test("reads a filing's defined short name as the company it defines", () => {
    const defined = row("77568", entity("612871", "Itochu Chemical Frontier Corporation (“Itochu”)"), { role: "supplier", direction: "in" });
    const short = row("77573", entity("612876", "Itochu"), { role: "supplier", direction: "in" });
    // Two filings' licensors are two companies: a defined term joins only a company bearing it as its name.
    const licensorA = row("l1", entity("700", "Alpha Pharma Ltd. (“Licensor”)"), { role: "supplier", direction: "in" });
    const licensorB = row("l2", entity("701", "Beta Bio Inc. (“Licensor”)"), { role: "supplier", direction: "in" });
    expect(names([defined, short, licensorA, licensorB])).toEqual(["Itochu Chemical Frontier Corporation (“Itochu”)", "Alpha Pharma Ltd. (“Licensor”)", "Beta Bio Inc. (“Licensor”)"]);
  });

  test("reads a customer with its subcontractors as the customer, under its listing", () => {
    // HXL's tagged share names "Boeing company and its subcontractors"; its text row names BOEING CO, listed.
    const tagged = customer("20702", entity("26009", "Boeing company and its subcontractors"), { sourceKind: "xbrl", pctOfRevenue: 13, pctBasis: "revenue" });
    const listed = customer("64740", entity("107", "BOEING CO", "BA", { exchange: "NYSE" }));
    const [boeing, ...rest] = mergeCompanyRows([tagged, listed]);
    expect(rest).toEqual([]);
    expect(boeing).toMatchObject({ id: "20702", pctOfRevenue: 13, counterparty: { ticker: "BA", name: "BOEING CO" } });
  });

  test("reads an undisclosed customer whose label names a company as that company", () => {
    // WMG tags Spotify's share of revenue under an undisclosed member labelled with its name, beside Spotify's share of receivables.
    const tagged = customer("93400", entity("29840", "Undisclosed customer (Spotify)", null, { anonymous: true }), { sourceKind: "xbrl", pctOfRevenue: 21, pctBasis: "revenue", confidence: 0.9 });
    const receivables = customer("93398", entity("158", "Spotify Technology S.A.", "SPOT", { exchange: "NYSE" }), { sourceKind: "xbrl", pctOfRevenue: 18, pctBasis: "receivables", confidence: 1 });
    const youtube = customer("93401", entity("29838", "Undisclosed customer (YouTube)", null, { anonymous: true }), { sourceKind: "xbrl", pctOfRevenue: 14, pctBasis: "revenue" });
    const named = customer("93445", entity("289965", "YouTube"));
    // A placeholder names no company, whatever company shares its word.
    const placeholder = customer("s1", entity("11311", "Undisclosed customer (Commercial)", null, { anonymous: true }), { pctOfRevenue: 30, pctBasis: "revenue" });
    const metals = customer("s2", entity("900", "Commercial Metals Company", "CMC", { exchange: "NYSE" }));
    const merged = mergeCompanyRows([tagged, receivables, youtube, named, placeholder, metals]);
    expect(merged.map((entry) => [entry.counterparty.name, entry.pctOfRevenue, entry.pctBasis])).toEqual([
      ["Spotify Technology S.A.", 21, "revenue"], ["YouTube", 14, "revenue"], ["Undisclosed customer (Commercial)", 30, "revenue"], ["Commercial Metals Company", null, null],
    ]);
    // The flow sizes Spotify by its share of revenue, against the largest one (30%).
    expect(flowBands(merged, 10).customers.find((node) => node.row?.counterparty.ticker === "SPOT")?.weight).toBeCloseTo(0.7);
  });

  test("reads group words and the legal forms a name keeps as the same company", () => {
    const adecco = row("a1", entity("482684", "Adecco"));
    const group = row("a2", entity("304658", "The Adecco Group"));
    const privateLimited = customer("n1", entity("562621", "Nephrocare Health Services Private Limited"));
    const limited = customer("n2", entity("562623", "Nephrocare Health Services Limited"));
    // Two listings stay two companies, whatever their names share.
    const softbankGroup = row("s1", entity("9984", "SoftBank Group Corp.", "9984", { exchange: "JPX" }));
    const softbank = row("s2", entity("9434", "SoftBank Corp.", "9434", { exchange: "JPX" }));
    expect(names([adecco, group, privateLimited, limited, softbankGroup, softbank])).toEqual(["Adecco", "Nephrocare Health Services Private Limited", "SoftBank Group Corp.", "SoftBank Corp."]);
  });
});

describe("one node per company in the graph", () => {
  const listed = (id: string, name: string, ticker: string) => entity(id, name, ticker, { exchange: "NYSE" });
  function link(id: string, from: SupplyEntity, to: SupplyEntity, relationship: GraphPayload["links"][number]["relationship"], quotes = [`${from.name} names ${to.name}.`]) {
    const items: GraphEvidence[] = quotes.map((quote, index) => ({
      id: `${id}:${index}`, fromEntity: from.id, toEntity: to.id, reportingEntity: from.id, from, to, reporter: from,
      role: relationship === "commerce" ? "customer" : relationship, sourceKind: "filing_text", tier: "primary", jurisdiction: "US",
      filingUrl: `https://www.sec.gov/Archives/edgar/data/${from.id}/000000000026000001/annual.htm`, form: "10-K", filedDate: "2026-03-01",
      period: "2025-12-31", asOf: "2025-12-31", confidence: 0.9, quote,
    }));
    return { id, from: from.id, to: to.id, relationship, evidence: items, primaryEvidenceId: items[0]!.id, confidence: 0.9, weight: 0.5 };
  }
  const path = (id: string, nodes: SupplyEntity[], links: string[], score: number): GraphPath =>
    ({ id, nodeIds: nodes.map((node) => node.id), linkIds: links, hops: links.length, score, confidence: 0.9, exposure: null });
  const reach = (direction: "upstream" | "downstream", route: GraphPath) => ({ entityId: route.nodeIds.at(-1)!, direction, hops: route.hops, bestPath: route, shortestPath: route });
  const graph = (focus: SupplyEntity, nodes: SupplyEntity[], links: GraphPayload["links"], lists: Partial<Pick<GraphPayload, "upstream" | "downstream" | "related">>): GraphPayload => ({
    symbol: focus.ticker!, entity: focus, target: null, status: "available", nodes: [focus, ...nodes], links, upstream: [], downstream: [], related: [], ...lists, paths: [],
    options: DEFAULT_GRAPH_OPTIONS, requestedDepth: 2, access: "full", maxDepth: 4, truncated: false,
    search: { complete: true, reasons: [], exploredStates: 1, maxStates: 1 }, asOf: null, snapshotAt: "2026-11-30T00:00:00.000Z", methodology: "",
  });

  test("draws a company filed under two entities once and lists its best route once", () => {
    // BBSI's competitors ManpowerGroup and Kelly each name Adecco, one as "The Adecco Group", one as "Adecco Group".
    const bbsi = listed("1", "Barrett Business Services Inc", "BBSI"), man = listed("2", "ManpowerGroup Inc.", "MAN"), kelly = listed("3", "Kelly Services Inc", "KELYA");
    const adecco = entity("304658", "The Adecco Group"), adeccoGroup = entity("482684", "Adecco Group");
    const viaMan = path("p1", [bbsi, man, adecco], ["l1", "l2"], 0.5), viaKelly = path("p2", [bbsi, kelly, adeccoGroup], ["l3", "l4"], 0.4);
    const data = validateGraph(graph(bbsi, [man, kelly, adecco, adeccoGroup],
      [link("l1", bbsi, man, "competitor"), link("l2", man, adecco, "competitor"), link("l3", bbsi, kelly, "competitor"), link("l4", kelly, adeccoGroup, "competitor")],
      { related: [reach("upstream", viaMan), reach("upstream", viaKelly), reach("downstream", viaMan), reach("downstream", viaKelly)] }));
    expect(data.nodes.map((node) => node.name)).toEqual(["Barrett Business Services Inc", "ManpowerGroup Inc.", "Kelly Services Inc", "The Adecco Group"]);
    expect(data.related.map((entry) => [entry.direction, entry.bestPath.nodeIds])).toEqual([["upstream", ["1", "2", "304658"]]]);
    expect(data.links.find((entry) => entry.id === "l4")).toMatchObject({ from: "3", to: "304658" });
  });

  test("drops a link inside one company from the routes over it", () => {
    // ZTO's operating company under its own name: the route on to SF Express starts at ZTO.
    const zto = listed("748", "ZTO Express (Cayman) Inc.", "ZTO"), operating = entity("278175", "ZTO Express Co., Ltd."), sf = entity("900", "SF Express");
    const data = validateGraph(graph(zto, [operating, sf], [link("l1", zto, operating, "commerce"), link("l2", operating, sf, "commerce")], {
      upstream: [reach("upstream", path("p1", [zto, operating], ["l1"], 0.9)), reach("upstream", path("p2", [zto, operating, sf], ["l1", "l2"], 0.5))],
    }));
    expect(data.nodes.map((node) => node.id)).toEqual(["748", "900"]);
    expect(data.upstream.map((entry) => [entry.entityId, entry.hops, entry.bestPath.nodeIds, entry.bestPath.linkIds])).toEqual([["900", 1, ["748", "900"], ["l2"]]]);
  });
});
