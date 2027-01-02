import { describe, expect, test } from "bun:test";
import type { SupplyEntity, SupplyEvidenceItem, SupplyRow } from "../../../../api-client/supply-chain";
import { DEFAULT_GRAPH_OPTIONS, type GraphEvidence, type GraphPath, type GraphPayload } from "../../../../api-client/supply-chain-graph";
import { validateGraph } from "./graph-client";
import { validSupplyRow } from "./client";
import { graphNodes, hasSupplyNetwork, lockedGroups, supplyOpeningTab } from "./graph-model";
import { flowBands, mergeCompanyRows, periodDate, shownSupplyRows, supplyRoleCounts } from "./model";
import { periodText } from "../exposure/model";
import { exposureHeadless } from "../exposure/headless";
import type { ExposurePayload } from "../../../../api-client/exposure";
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

  test("shows two cuts of one passage as one line of evidence, the longer", () => {
    // The core table keeps the paragraph up to the list, the extractor the sentence from the list on.
    const paragraph = row("36766", entity("23", "CISCO SYSTEMS, INC.", "CSCO"), {
      quote: "In recent years, we have experienced increased competition from ODMs. We believe our principal competitors include: • global technology vendors, such as Cisco, Dell, Hewlett-Packard Enterprise, and Lenovo;",
    });
    const sentence = row("l2:244", entity("23", "CISCO SYSTEMS, INC.", "CSCO"), {
      evidence: [evidence("322", "We believe our principal competitors include: • global technology vendors, such as Cisco, Dell, Hewlett-Packard Enterprise, and Lenovo; and • ODMs, such as Foxconn.")],
    });
    const other = row("36770", entity("23", "CISCO SYSTEMS, INC.", "CSCO"), { quote: "Cisco also resells our servers." });
    expect(mergeCompanyRows([paragraph, sentence, other])[0]!.evidence!.map((item) => item.id)).toEqual(["row:36766", "row:36770"]);

    // A cut the passage holds gives way to the passage, wherever it comes; a short quote inside it is not the passage.
    const passage = "We believe our principal competitors include global technology vendors, such as Cisco, Dell, Hewlett-Packard Enterprise, and Lenovo.";
    const cut = "global technology vendors, such as Cisco, Dell, Hewlett-Packard Enterprise";
    const quoted = (id: string, quote: string) => row(id, entity("23", "CISCO SYSTEMS, INC.", "CSCO"), { evidence: [evidence(id, quote)] });
    const evidenceOf = (rows: SupplyRow[]) => mergeCompanyRows(rows)[0]!.evidence!.map((item) => item.id);
    expect(evidenceOf([quoted("cut", cut), quoted("passage", passage), quoted("other", "Cisco also resells our servers.")])).toEqual(["passage", "other"]);
    expect(evidenceOf([quoted("passage", passage), quoted("cut", cut)])).toEqual(["passage"]);
    expect(evidenceOf([quoted("short", "such as Cisco, Dell"), quoted("passage", passage)])).toEqual(["short", "passage"]);
  });

  test("counts the companies the table lists, with a filter on", () => {
    // The default filter leaves out Acme Group's reported row: the table lists Acme and Acme Holdings as one company.
    const customer = (id: string, counterparty: SupplyEntity, extra: Partial<SupplyRow> = {}) => row(id, counterparty, { role: "customer", direction: "out", ...extra });
    const says = [customer("x1", entity("1", "Acme")), customer("x2", entity("2", "Acme Holdings")), customer("x3", entity("3", "Acme Group"), { tier: 4, sourceKind: "news" }),
      customer("f1", entity("8828", "Fidelity")), customer("f2", entity("1136893", "Fidelity National Information Services, Inc.", "FIS", { exchange: "NYSE" }))];
    // Names SMCI: names the says table never holds.
    const names = [row("x4", entity("4", "Acme International"), { role: "supplier", direction: "in" }), row("f3", entity("280178", "Fidelity Investments"), { role: "supplier", direction: "in" })];
    const data = { says, names, counts: { says: { ...ZERO, customer: 5 }, names: { ...ZERO, supplier: 2 } } };
    const options = supplyOptions();
    const listed = shownSupplyRows(says, options);
    expect(listed.map((entry) => entry.counterparty.name)).toEqual(["Acme", "Fidelity", "Fidelity National Information Services, Inc."]);
    expect(supplyRoleCounts(data, ["says"], options)).toEqual([{ role: "customer", counterparties: listed.length, locked: 0 }]);
    // The flow over both views counts the cards it draws.
    const flow = flowBands([...listed, ...shownSupplyRows(names, options)], 10);
    expect(supplyRoleCounts(data, ["says", "names"], options).map((count) => [count.role, count.counterparties]))
      .toEqual([["customer", flow.customers.length], ["supplier", flow.suppliers.length]]);
  });
});

describe("one company under its name variants", () => {
  const customer = (id: string, counterparty: SupplyEntity, extra: Partial<SupplyRow> = {}) => row(id, counterparty, { role: "customer", direction: "out", ...extra });
  const names = (rows: SupplyRow[]) => mergeCompanyRows(rows).map((entry) => entry.counterparty.name);

  test("never reads a name as a longer one that starts with it", () => {
    // Each short name is a company of its own beside the one listed company whose name it starts.
    const samsungSdi = entity("006400", "Samsung SDI Co., Ltd.", "006400", { exchange: "KRX" });
    for (const [short, listed] of [
      ["Fidelity", entity("1136893", "Fidelity National Information Services, Inc.", "FIS", { exchange: "NYSE" })],
      ["American", entity("4962", "American Express Company", "AXP", { exchange: "NYSE" })],
      ["Samsung", samsungSdi],
      ["Mitsubishi", entity("6503", "Mitsubishi Electric Corporation", "6503", { exchange: "JPX" })],
      // WMG's 10-K names Tencent Music Entertainment Group, listed, and in another passage "Tencent Music": the server's to link.
      ["Tencent Music", entity("813", "Tencent Music Entertainment Group", "TME", { exchange: "NYSE" })],
    ] as const) expect(names([customer("s", entity("9", short)), customer("l", listed)])).toEqual([short, listed.name]);
    // Nor is an undisclosed customer whose label starts a company's name.
    expect(names([customer("u", entity("29840", "Undisclosed customer (Samsung)", null, { anonymous: true })), customer("l", samsungSdi)]))
      .toEqual(["Undisclosed customer (Samsung)", "Samsung SDI Co., Ltd."]);
    // A group word that tells two names apart keeps them apart, and the bare name belongs to neither.
    expect(names([customer("h", entity("1", "Acme Holdings Inc.")), customer("i", entity("2", "Acme International")), customer("a", entity("3", "Acme"))]))
      .toEqual(["Acme Holdings Inc.", "Acme International", "Acme"]);
  });

  test("reads a filing's defined short name as the company it defines", () => {
    const defined = row("77568", entity("612871", "Itochu Chemical Frontier Corporation (“Itochu”)"), { role: "supplier", direction: "in" });
    const short = row("77573", entity("612876", "Itochu"), { role: "supplier", direction: "in" });
    // Two filings' licensors are two companies: a defined term joins only a company bearing it as its name.
    const licensorA = row("l1", entity("700", "Alpha Pharma Ltd. (“Licensor”)"), { role: "supplier", direction: "in" });
    const licensorB = row("l2", entity("701", "Beta Bio Inc. (“Licensor”)"), { role: "supplier", direction: "in" });
    const licensor = row("l3", entity("702", "Licensor"), { role: "supplier", direction: "in" });
    expect(names([defined, short, licensorA, licensorB, licensor]))
      .toEqual(["Itochu Chemical Frontier Corporation (“Itochu”)", "Alpha Pharma Ltd. (“Licensor”)", "Beta Bio Inc. (“Licensor”)", "Licensor"]);
    // A short name a listing bears is that listing: the subsidiary that defined it stays apart.
    const parent = row("p1", entity("8001", "ITOCHU Corporation", "8001", { exchange: "JPX" }), { role: "supplier", direction: "in" });
    expect(names([defined, short, parent])).toEqual(["Itochu Chemical Frontier Corporation (“Itochu”)", "ITOCHU Corporation"]);
  });

  test("reads a customer with its subcontractors as the customer, under its listing", () => {
    // HXL's tagged share names "Boeing company and its subcontractors"; its text row names BOEING CO, listed.
    const tagged = customer("20702", entity("26009", "Boeing company and its subcontractors"), { sourceKind: "xbrl", pctOfRevenue: 13, pctBasis: "revenue" });
    const listed = customer("64740", entity("107", "BOEING CO", "BA", { exchange: "NYSE" }));
    const [boeing, ...rest] = mergeCompanyRows([tagged, listed]);
    expect(rest).toEqual([]);
    expect(boeing).toMatchObject({ id: "20702", pctOfRevenue: 13, counterparty: { ticker: "BA", name: "BOEING CO" } });
  });

  test("reads an undisclosed customer whose label is a company's name as that company", () => {
    // WMG tags YouTube's share of revenue under an undisclosed member labelled with its name; a passage names YouTube.
    const youtube = customer("93401", entity("29838", "Undisclosed customer (YouTube)", null, { anonymous: true }), { sourceKind: "xbrl", pctOfRevenue: 14, pctBasis: "revenue" });
    const named = customer("93445", entity("289965", "YouTube"));
    // A label that only starts a company's name is not that company.
    const spotify = customer("93400", entity("29840", "Undisclosed customer (Spotify)", null, { anonymous: true }), { sourceKind: "xbrl", pctOfRevenue: 21, pctBasis: "revenue" });
    const technology = customer("93398", entity("158", "Spotify Technology S.A.", "SPOT", { exchange: "NYSE" }), { sourceKind: "xbrl", pctOfRevenue: 18, pctBasis: "receivables" });
    // A placeholder names no company, whatever company shares its word.
    const placeholder = customer("s1", entity("11311", "Undisclosed customer (Commercial)", null, { anonymous: true }), { pctOfRevenue: 30, pctBasis: "revenue" });
    const metals = customer("s2", entity("900", "Commercial Metals Company", "CMC", { exchange: "NYSE" }));
    const merged = mergeCompanyRows([youtube, named, spotify, technology, placeholder, metals]);
    expect(merged.map((entry) => [entry.counterparty.name, entry.pctOfRevenue, entry.pctBasis])).toEqual([
      ["YouTube", 14, "revenue"], ["Undisclosed customer (Spotify)", 21, "revenue"], ["Spotify Technology S.A.", 18, "receivables"],
      ["Undisclosed customer (Commercial)", 30, "revenue"], ["Commercial Metals Company", null, null],
    ]);
    // The flow sizes YouTube by its tagged share of revenue, against the largest one (30%).
    expect(flowBands(merged, 10).customers.find((node) => node.row?.counterparty.name === "YouTube")?.weight).toBeCloseTo(14 / 30);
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

describe("opening supply chain view", () => {
  test("opens on a usable graph unless space, coverage or the saved choice dictates otherwise", () => {
    const nodes = [SMCI, entity("2", "Group", null, { aggregate: true }), entity("3", "Customer A", null, { anonymous: true }),
      entity("4", "Alpha"), entity("5", "Bravo")];
    expect(hasSupplyNetwork({ entity: SMCI, nodes })).toBe(false);
    expect(hasSupplyNetwork({ entity: SMCI, nodes: [...nodes, entity("6", "Charlie")] })).toBe(true);
    expect(supplyOpeningTab("auto", 95, 22, false, true)).toBe("graph");
    expect(supplyOpeningTab("auto", 45, 22, false, false)).toBe("table");
    expect(supplyOpeningTab("auto", 95, 12, false, true)).toBe("table");
    expect(supplyOpeningTab("auto", 95, 22, true, false)).toBe("table");
    expect(supplyOpeningTab("graph", 40, 12, true, true)).toBe("graph");
    expect(supplyOpeningTab("table", 95, 22, false, false)).toBe("table");
    expect(supplyOpeningTab("flow", 95, 22, false, false)).toBe("flow");
    expect(supplyOpeningTab("path", 95, 22, false, false)).toBe("path");
    expect(supplyOpeningTab("path", 95, 22, false, true)).toBe("graph");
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

  test("only previews can omit the source text and graph evidence", () => {
    const peer = listed("2", "Supplier", "PART");
    const withheld = row("sample", peer, { quote: "", filingUrl: "", accession: null, quoteMatchMode: null });
    expect(validSupplyRow(withheld, true)).toBe(true);
    expect(validSupplyRow(withheld)).toBe(false);
    expect(validSupplyRow({ ...withheld, filingUrl: "bad" }, true)).toBe(false);
    const route = path("route", [SMCI, peer], ["link"], 0.9);
    const data = graph(SMCI, [peer], [{ ...link("link", peer, SMCI, "commerce"), evidence: [], primaryEvidenceId: "" }],
      { upstream: [reach("upstream", route)] });
    expect(() => validateGraph(data)).toThrow();
    const sample = validateGraph({ ...data, access: "preview", maxDepth: 1, requestedDepth: 1, options: { ...DEFAULT_GRAPH_OPTIONS, depth: 1 } });
    expect(sample.links[0]!.evidence).toEqual([]);
    expect(sample.upstream[0]!.entityId).toBe(peer.id);
  });

  test("preview counts cannot add entities or push a named peer off its page", () => {
    const peer = listed("2", "Supplier", "PART");
    const route = path("route", [SMCI, peer], ["link"], 0.9);
    const data = graph(SMCI, [peer], [link("link", peer, SMCI, "commerce")], { upstream: [reach("upstream", route)] });
    const preview = { ...data, access: "preview" as const };
    const hiddenConnections = { suppliers: 1, customers: 0, other: 8 };
    const sample = validateGraph({ ...preview, hiddenConnections });
    const nodes = graphNodes(sample, [], null);
    expect(lockedGroups(sample, nodes, 6).map(group => [group.label, group.column])).toEqual([["+1 supplier", -1], ["+8 other links", 1]]);
    expect(nodes.map(node => node.entity.id)).toEqual([peer.id, SMCI.id]);
    expect(sample.links).toHaveLength(1);
    expect(lockedGroups(sample, nodes, 5)).toEqual([]);
    expect(lockedGroups(preview, nodes, 12)).toEqual([]);
    expect(lockedGroups({ ...preview, hiddenConnections: { suppliers: 0, customers: 0, other: 0 } }, nodes, 12)).toEqual([]);
    expect(() => validateGraph({ ...data, hiddenConnections })).toThrow();
    for (const other of [-1, 1.5, Infinity, Number.MAX_SAFE_INTEGER]) {
      expect(() => validateGraph({ ...preview, hiddenConnections: { ...hiddenConnections, other } })).toThrow();
    }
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

  test("keeps a group and its listed subsidiary apart, and the link between them", () => {
    const focus = listed("1", "Focus Corp", "FOC"), group = entity("2", "Samsung"), sdi = entity("006400", "Samsung SDI Co., Ltd.", "006400", { exchange: "KRX" });
    const data = validateGraph(graph(focus, [group, sdi], [link("l1", focus, group, "commerce"), link("l2", group, sdi, "partner")], {
      downstream: [reach("downstream", path("p1", [focus, group], ["l1"], 0.9)), reach("downstream", path("p2", [focus, group, sdi], ["l1", "l2"], 0.5))],
    }));
    expect(data.nodes.map((node) => node.id)).toEqual(["1", "2", "006400"]);
    expect(data.links.map((entry) => entry.id)).toEqual(["l1", "l2"]);
    expect(data.downstream.map((entry) => entry.bestPath.nodeIds)).toEqual([["1", "2"], ["1", "2", "006400"]]);
  });

  test("shows a link's two cuts of one passage once, the longer speaking for it", () => {
    const smci = listed("498", "Super Micro Computer, Inc.", "SMCI"), cisco = listed("23", "CISCO SYSTEMS, INC.", "CSCO");
    const passage = "We believe our principal competitors include global technology vendors, such as Cisco, Dell, Hewlett-Packard Enterprise, and Lenovo.";
    const evidenceOf = (quotes: string[]) => {
      const [line] = validateGraph(graph(smci, [cisco], [link("l1", smci, cisco, "competitor", quotes)], {})).links;
      return [line!.primaryEvidenceId, line!.evidence.map((item) => item.id)];
    };
    expect(evidenceOf(["global technology vendors, such as Cisco, Dell, Hewlett-Packard Enterprise", passage])).toEqual(["l1:1", ["l1:1"]]);
    expect(evidenceOf(["such as Cisco, Dell", passage])).toEqual(["l1:0", ["l1:0", "l1:1"]]);
  });

  test("formats 14-digit Korean filing receipt IDs as dates and gives EXPO a disclosure freshness footer", async () => {
    expect(periodDate("20251222900787")).toBe("22 Dec 2025");
    expect(periodText("20251222900787")).toBe("22 Dec 2025");
    expect(periodText("0001045810-26-000052")).toBe("—");
    const scenario = { id: "test", label: "Test", shocks: [{ id: "s1", kind: "country" as const, target: "CN", changePct: -10 }] };
    const payload: ExposurePayload = {
      version: 1, access: "full", depth: 2, evaluatedAt: "2026-12-04T00:00:00Z",
      requestedHoldings: 1, lockedHoldings: 0, scenario,
      holdings: [], unknowns: [], methodology: [],
      portfolio: {
        netWeight: 1, grossWeight: 1, cashWeight: null, residualWeight: 0, unknownGrossWeight: 1, measures: [],
        concentrations: [{
          kind: "country", key: "KR", label: "KR", basis: null, period: "20251222900787",
          grossExposurePct: null, signedExposurePct: null, grossHoldingWeight: 1, symbols: ["VOW3:XETRA"], evidence: [], incomplete: true,
        }],
      },
    };
    const report = await exposureHeadless.load(
      { rawArgument: "VOW3.DE=100%", symbols: ["VOW3.DE=100%"], options: { custom: JSON.stringify(scenario) } } as never,
      { apiClient: { analyzeCloudExposure: async () => payload }, marketData: {}, signal: new AbortController().signal } as never,
    );
    expect(report.freshness).toEqual({ status: "not-a-feed", basis: "company disclosures", asOf: "2025-12-22" });
    const concentrations = report.sections.find((section) => section.title === "Concentrations")!;
    const periodCol = concentrations.textColumns!.find((col) => col.key === "period")!;
    expect(periodCol.format!(null, concentrations.textRows![0]!)).toBe("22 Dec 2025");
  });
});
