import { apiClient } from "../../../api-client";
import type { SupplyEntity } from "../../../api-client/supply-chain";
import { DEFAULT_GRAPH_OPTIONS, supplyGraphQuery, type GraphEvidence, type GraphOptions, type GraphPayload, type GraphPath } from "../../../api-client/supply-chain-graph";
import { dateOptionError, readCalendarDate } from "../../../utils/calendar-date";
import { isCalendarDay, isFraction, isNullableCalendarDay } from "../../../utils/guards";
import { batchReplyItems, createCloudBatchAhead, createCloudEndpoint } from "../shared/cloud-resource";
import { laterSupplyEvidence, normalizeSupplyRow, validPeriodMonths, validSupplyEntity, validSupplyRow } from "./client";
import { graphEvidenceRow } from "./graph-evidence";
import { companyKeysOf, distinctPassages, samePassage } from "./model";
import { activeRelationship, isUnconfirmed } from "./trust";

const id = (x: unknown): x is string => typeof x === "string" && x.length > 0;
type GraphLink = GraphPayload["links"][number];
type GraphReach = GraphPayload["upstream"][number];

/**
 * One node per company. The server can hold one company under several
 * entities (The Adecco Group and Adecco Group, Weatherford listed and not),
 * each a node, so the graph drew it twice and listed a route to each. The
 * nodes of one company become the one that speaks for it: the focus, the
 * target, else a listed one, else a named one. Links between the same two
 * companies with the same relationship become one with all their evidence. A
 * link inside one company drops out of the routes over it, and a route that
 * comes back to a company it left is no route. A company reached in one
 * direction keeps its best route and its shortest, as one reach.
 */
function mergeGraphCompanies(data: GraphPayload): GraphPayload {
  const keys = companyKeysOf(data.nodes);
  const rank = (node: SupplyEntity) => node.id === data.entity?.id ? 0 : node.id === data.target?.id ? 1 : node.ticker ? 2 : node.anonymous ? 4 : 3;
  const leads = new Map<string, SupplyEntity>();
  for (const node of data.nodes) {
    const key = keys.get(node)!, held = leads.get(key);
    if (!held || rank(node) < rank(held)) leads.set(key, node);
  }
  const lead = new Map(data.nodes.map(node => [node.id, leads.get(keys.get(node)!)!.id]));
  if (data.nodes.every(node => lead.get(node.id) === node.id)) return data;
  const as = (node: string) => lead.get(node) ?? node;
  const linkIds = new Map<string, string>();
  const links = new Map<string, GraphLink>();
  for (const link of data.links) {
    const from = as(link.from), to = as(link.to);
    if (from === to) continue;
    const ends = link.relationship === "partner" || link.relationship === "competitor" ? [from, to].sort() : [from, to];
    const key = JSON.stringify([link.relationship, ...ends]);
    const held = links.get(key);
    linkIds.set(link.id, held?.id ?? link.id);
    links.set(key, held ? { ...held, evidence: [...held.evidence, ...link.evidence.filter(item => !held.evidence.some(other => other.id === item.id))],
      confidence: Math.max(held.confidence, link.confidence), weight: Math.max(held.weight, link.weight) } : { ...link, from, to });
  }
  const reroute = (path: GraphPath): GraphPath | null => {
    const nodeIds = [as(path.nodeIds[0]!)], hops: string[] = [];
    path.linkIds.forEach((link, index) => {
      const next = as(path.nodeIds[index + 1]!);
      if (next === nodeIds.at(-1)) return;
      nodeIds.push(next);
      hops.push(linkIds.get(link)!);
    });
    if (!hops.length || new Set(nodeIds).size !== nodeIds.length) return null;
    return { ...path, nodeIds, linkIds: hops, hops: hops.length, exposure: path.exposure && { ...path.exposure, denominatorEntityId: as(path.exposure.denominatorEntityId) } };
  };
  const reaches = (list: readonly GraphReach[]) => {
    const merged = new Map<string, GraphReach>();
    for (const reach of list) {
      const rerouted = reroute(reach.bestPath), quickest = reroute(reach.shortestPath);
      const best = rerouted ?? quickest, shortest = quickest ?? rerouted;
      if (!best || !shortest) continue;
      const entry: GraphReach = { ...reach, entityId: as(reach.entityId), bestPath: best, shortestPath: shortest, hops: shortest.hops };
      const key = JSON.stringify([entry.entityId, entry.direction]);
      const held = merged.get(key);
      merged.set(key, !held ? entry : { ...held,
        bestPath: entry.bestPath.score > held.bestPath.score ? entry.bestPath : held.bestPath,
        shortestPath: entry.shortestPath.hops < held.shortestPath.hops ? entry.shortestPath : held.shortestPath,
        hops: Math.min(held.hops, entry.hops) });
    }
    return [...merged.values()];
  };
  const routes = new Set<string>();
  const paths = data.paths.flatMap(path => {
    const entry = reroute(path), key = entry && JSON.stringify([entry.nodeIds, entry.linkIds]);
    if (!entry || routes.has(key!)) return [];
    routes.add(key!);
    return [entry];
  });
  return { ...data, nodes: data.nodes.filter(node => lead.get(node.id) === node.id), links: [...links.values()],
    upstream: reaches(data.upstream), downstream: reaches(data.downstream), related: reaches(data.related), paths };
}

/**
 * A link's evidence one line per passage: the core table and the extractor can cut one paragraph of a filing twice
 * (SMCI's 10-K on Cisco). The longer cut stays, and speaks for the link when the other was its primary evidence.
 */
function distinctLinkEvidence(link: GraphLink): Pick<GraphLink, "evidence" | "primaryEvidenceId"> {
  const primary = link.evidence.find(item => item.id === link.primaryEvidenceId)!;
  const document = (item: GraphEvidence) => item.filingUrl.split("#")[0];
  const figure = (item: GraphEvidence) => JSON.stringify([item.tier, item.pctOfRevenue ?? null, item.usd ?? null, item.nativeAmount ?? null]);
  const kept = distinctPassages([primary, ...link.evidence.filter(item => item !== primary)], (other, item) => other.id === item.id
    || document(other) === document(item) && figure(other) === figure(item) && samePassage(other.quote, item.quote), item => item.quote);
  return { evidence: link.evidence.filter(item => kept.includes(item)), primaryEvidenceId: kept[0]!.id };
}

export function validateGraph(data: GraphPayload, requestedCutoff?: string): GraphPayload {
  try {
    if (!data || !id(data.symbol) || !["available", "unavailable"].includes(data.status) || !["full", "preview"].includes(data.access)
      || !Array.isArray(data.nodes) || !data.nodes.every(validSupplyEntity) || !Array.isArray(data.links)
      || typeof data.truncated !== "boolean" || typeof data.search?.complete !== "boolean" || !Array.isArray(data.search.reasons)
      || !data.search.reasons.every(id) || !Number.isFinite(Date.parse(data.snapshotAt)) || !isNullableCalendarDay(data.asOf)) throw 0;
    const nodes = new Set(data.nodes.map(node => node.id));
    const links = new Map(data.links.map(link => [link.id, link]));
    if (nodes.size !== data.nodes.length || links.size !== data.links.length || (data.entity && !nodes.has(data.entity.id))
      || (data.target && !validSupplyEntity(data.target))) throw 0;
    for (const link of data.links) {
      if (!id(link.id) || !nodes.has(link.from) || !nodes.has(link.to) || !isFraction(link.confidence) || !isFraction(link.weight)
        || !["commerce", "partner", "competitor", "investee"].includes(link.relationship) || !Array.isArray(link.evidence)
        || !link.evidence.some(item => item.id === link.primaryEvidenceId)) throw 0;
      for (const item of link.evidence) {
        const row = graphEvidenceRow(item);
        if (!validSupplyRow(row) || !activeRelationship(row) || isUnconfirmed(row)
          || !validSupplyEntity(item.from) || !validSupplyEntity(item.to)
          || !["structured", "primary", "secondary", "imported"].includes(item.tier)) throw 0;
      }
    }
    const path = (entry: GraphPath) => {
      if (!id(entry.id) || !Number.isInteger(entry.hops) || entry.hops < 1 || entry.hops > 4 || !isFraction(entry.score) || !isFraction(entry.confidence)
        || entry.linkIds.length !== entry.hops || entry.nodeIds.length !== entry.hops + 1 || new Set(entry.nodeIds).size !== entry.nodeIds.length
        || !entry.nodeIds.every(node => nodes.has(node))) throw 0;
      entry.linkIds.forEach((key, index) => {
        const link = links.get(key), a = entry.nodeIds[index], b = entry.nodeIds[index + 1];
        if (!link || !(link.from === a && link.to === b || link.to === a && link.from === b)) throw 0;
      });
      if (entry.exposure && (entry.linkIds.some(id => graphEvidenceRow(links.get(id)!.evidence.find(item => item.id === links.get(id)!.primaryEvidenceId)!).tier !== 1) || entry.exposure.estimated !== entry.hops > 1 || !Number.isFinite(entry.exposure.pct) || entry.exposure.pct < 0 || entry.exposure.pct > 100
        || !entry.nodeIds.includes(entry.exposure.denominatorEntityId) || !["revenue", "receivables", "cost", "purchases"].includes(entry.exposure.basis) || !validPeriodMonths(entry.exposure.periodMonths))) throw 0;
    };
    data.paths.forEach(path);
    for (const entry of [...data.upstream, ...data.downstream, ...data.related]) {
      if (!nodes.has(entry.entityId)) throw 0;
      path(entry.bestPath); path(entry.shortestPath);
    }
    const o = data.options;
    if (!Number.isInteger(o.depth) || o.depth < 1 || o.depth > 4 || !["both", "upstream", "downstream"].includes(o.direction)
      || !isFraction(o.minConfidence) || !Number.isFinite(o.minPct) || o.minPct < 0 || o.minPct > 100 || !Number.isInteger(o.limit) || o.limit < 1 || o.limit > 50
      || !["score", "shortest"].includes(o.ranking) || ![o.roles, o.sources, o.tiers].every(Array.isArray)
      || (o.asOf !== undefined && !isCalendarDay(o.asOf))) throw 0;
  } catch { throw new Error("The server returned an unreadable supply chain graph"); }
  const echoed = data.options.asOf;
  const latestPreview = data.access === "preview" && !echoed;
  if (requestedCutoff && echoed !== requestedCutoff && !latestPreview) {
    throw new Error(`Supply chain graph did not return the requested filing cutoff ${requestedCutoff}; none is shown.`);
  }
  const cutoff = latestPreview ? undefined : requestedCutoff ?? echoed;
  if (cutoff) {
    const futureExposure = ({ exposure }: GraphPath) => isCalendarDay(exposure?.period) && exposure.period > cutoff;
    if ((data.asOf && data.asOf > cutoff)
      || data.links.some(link => link.evidence.some(item => laterSupplyEvidence(graphEvidenceRow(item), cutoff)))
      || data.paths.some(futureExposure)
      || [...data.upstream, ...data.downstream, ...data.related].some(reach => futureExposure(reach.bestPath) || futureExposure(reach.shortestPath))) {
      throw new Error(`Supply chain graph returned disclosures published after ${cutoff}; none are shown.`);
    }
  }
  const graph = mergeGraphCompanies(data);
  // A partner or competitor link has no direction, so the server reaches the company over it both ways round:
  // the same route listed twice (SMCI's Cisco). A company reached upstream on one route and downstream on another keeps both.
  const route = (path: GraphPath) => [path.nodeIds, path.linkIds];
  const routes = new Set<string>();
  const related = graph.related.filter(reach => {
    const key = JSON.stringify([reach.entityId, route(reach.bestPath), route(reach.shortestPath)]);
    if (routes.has(key)) return false;
    routes.add(key);
    return true;
  });
  return { ...graph, related, links: graph.links.map(link => {
    const distinct = distinctLinkEvidence(link);
    return { ...link, primaryEvidenceId: distinct.primaryEvidenceId, evidence: distinct.evidence.map(item => {
      const row = normalizeSupplyRow(graphEvidenceRow(item));
      return { ...item, trustTier: row.tier, quote: row.quote, quoteLanguage: row.quoteLanguage, quoteGloss: row.quoteGloss,
        pctOfRevenue: row.pctOfRevenue, pctBasis: row.pctBasis, pctScope: row.pctScope,
        usd: row.usd, usdBasis: row.usdBasis, nativeAmount: row.nativeAmount, nativeCurrency: row.nativeCurrency, nativeScale: row.nativeScale,
        lastConfirmedAt: row.lastConfirmedAt, evidence: row.evidence };
    }) };
  }) };
}
const key = (symbol: string, target: string, options: Partial<GraphOptions>, access = "") => `${access}:${symbol.toUpperCase()}:${target.toUpperCase()}:${supplyGraphQuery(options)}`;
const graphEndpoint = createCloudEndpoint<{ symbol: string; target: string; options: Partial<GraphOptions>; access?: string }, GraphPayload, Pick<typeof apiClient, "getCloudSupplyGraph" | "getCloudSupplyPaths">>({
  kind: "supply-graph", schemaVersion: 2, policy: { staleMs: 300_000, expireMs: 86_400_000 },
  key: ({ symbol, target, options, access }) => key(symbol, target, options, access),
  defaultClient: apiClient,
  fetch: ({ symbol, target, options }, client) => target ? client.getCloudSupplyPaths(symbol, target, options) : client.getCloudSupplyGraph(symbol, options),
  validate: (data, { options }) => validateGraph(data, options.asOf), unavailableMessage: "Supply chain graph is not available yet.", unavailableStatuses: [404, 503],
});
export const graphCache = graphEndpoint.cache;
export const fetchSupplyGraph = (symbol: string, options: Partial<GraphOptions> = {}, target = "", client: Pick<typeof apiClient, "getCloudSupplyGraph" | "getCloudSupplyPaths"> = apiClient) =>
  graphEndpoint.fetch({ symbol, target, options }, { client });
export const cachedGraph = (symbol: string, target: string, options: GraphOptions, access: string) =>
  graphEndpoint.cached({ symbol, target, options, access });
export const loadGraph = (symbol: string, target: string, options: GraphOptions, access: string, force = false) =>
  graphEndpoint.load({ symbol, target, options, access }, { force });
export function supplyCutoff(input: Record<string, unknown>, paneCutoff?: unknown): string | undefined {
  const asOfText = String(input.asOf || input["as-of"] || paneCutoff || "").trim();
  const asOf = asOfText ? readCalendarDate(asOfText) : null;
  if (asOfText && !asOf) throw new Error(dateOptionError(asOfText, "", { subject: "a filing cutoff" }));
  return asOf ?? undefined;
}
export function graphOptions(input: Record<string, unknown>): GraphOptions {
  const asOf = supplyCutoff(input);
  const csv = (key: string) => String(input[key] ?? "").split(",").filter(Boolean);
  const options = { ...DEFAULT_GRAPH_OPTIONS, depth: Number(input.depth ?? 2), direction: String(input.direction ?? "both") as GraphOptions["direction"],
    roles: csv("roles") as GraphOptions["roles"], sources: csv("sources") as GraphOptions["sources"], tiers: csv("tiers") as GraphOptions["tiers"],
    minPct: Number(input.minPct ?? input["min-pct"] ?? 0), minConfidence: Number(input.minConfidence ?? input["min-confidence"] ?? 0), limit: Number(input.limit ?? 50),
    ranking: String(input.ranking ?? "score") as GraphOptions["ranking"], ...(asOf ? { asOf } : {}) };
  if (!Number.isInteger(options.depth) || options.depth < 1 || options.depth > 4 || !["both", "upstream", "downstream"].includes(options.direction)
    || !Number.isInteger(options.limit) || options.limit < 1 || options.limit > 50 || !["score", "shortest"].includes(options.ranking)
    || !isFraction(options.minConfidence) || !Number.isFinite(options.minPct) || options.minPct < 0 || options.minPct > 100
    || options.roles.some(value => !["customer", "supplier", "partner", "competitor", "investee"].includes(value))
    || options.sources.some(value => !["xbrl", "filing_text", "call", "news", "web", "import", "press_release"].includes(value))
    || options.tiers.some(value => !["structured", "primary", "secondary", "imported"].includes(value))) throw new Error("Invalid supply chain graph filters");
  return options;
}
/** Symbols per graphs batch request: a ripple's sixty holdings are two, read sixteen at a time on the server. */
const GRAPH_BATCH_MAX = 30;
const graphsAheadByOptions = new Map<string, ReturnType<typeof createCloudBatchAhead<GraphPayload>>>();
/**
 * Reads many symbols' graphs on one query ahead in a request per 30 (EARN
 * ripple's two hops), into the cache loadGraph reads. Answers the symbols stored.
 */
export function loadGraphsAhead(symbols: readonly string[], options: GraphOptions, access: string, force = false): Promise<Set<string>> {
  const query = supplyGraphQuery(options);
  let ahead = graphsAheadByOptions.get(query);
  if (!ahead) {
    ahead = createCloudBatchAhead(graphCache, {
      max: GRAPH_BATCH_MAX,
      validate: data => validateGraph(data, options.asOf),
      read: async (ids) => batchReplyItems(await apiClient.getCloudSupplyGraphs(ids, options))
        .flatMap((item) => item.graph ? [{ id: item.symbol.toUpperCase(), payload: item.graph }] : []),
    });
    graphsAheadByOptions.set(query, ahead);
  }
  return ahead(symbols.map((symbol) => ({ id: symbol.toUpperCase(), key: key(symbol, "", options, access) })), force);
}
