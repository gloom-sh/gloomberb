import { MISSING_VALUE } from "../../../utils/format";
import type { EarningsCalendarReport, EarningsTiming } from "../../../api-client/earnings";
import type { SupplyChainPayload, SupplyEntity, SupplyRow } from "../../../api-client/supply-chain";
import type { GraphPath, GraphPayload } from "../../../api-client/supply-chain-graph";
import { hongKongListingCode, listingSuffixVenue } from "../../../sources/listing-symbols";
import { canonicalExchange, isUsEquityExchange, parsePublicTickerKey } from "../../../utils/exchanges";
import { MIN_AVERAGE_REPORTS } from "../earnings/board-model";
import { exposureLabel } from "../supply-chain/graph-model";
import { knownSupplyPeriod } from "../supply-chain/model";

/** Days ahead the calendar is read. */
export const RIPPLE_DAYS = 30;

/** `customer`: the company buys from the holding. `supplier`: it sells to the holding. `partner`: the two work together. */
type RippleLink = "customer" | "supplier" | "partner";
/** How a row reads its link to the holding: `supplier to NVDA`. */
export const RIPPLE_LINK_LABELS: Record<RippleLink, string> = { customer: "customer of", supplier: "supplier to", partner: "partner of" };

export interface RippleRow {
  id: string;
  /** The company that reports, as its listing reads: a US listing bare, any other with its venue (`0700:HKEX`). */
  company: string;
  companyName: string;
  link: RippleLink;
  date: string;
  timing: EarningsTiming | null;
  /** Mean absolute move over the company's last reports, once it has as many as ERN requires. */
  averageMove: number | null;
  holding: string;
  /** Percent of `revenueOf`'s revenue, as that company's filing discloses it; null where none is disclosed. */
  pctOfRevenue: number | null;
  /** Whose revenue the share is of: the company whose filing disclosed it. */
  revenueOf: string | null;
  pctScope: string | null;
  /** The filing period of the share, as SPLC prints it: a call's quarter whose year was never recorded is `Q4`, never `null-Q4`. */
  period: string | null;
  /** The holding's own next report in the window, when it has one. */
  holdingDate: string | null;
}

/**
 * The listing a symbol names, as the calendar is asked for and matched on: a
 * US listing bare (`NVDA`, an over-the-counter one too), any other with its
 * venue (`2317:TWSE`, `0700:HKEX` however its code is padded). Null where no
 * listing can be told: no symbol, or a bare number with no venue, which could
 * be a code on any of several exchanges (2317 is on TWSE and on HKEX).
 */
export function rippleListing(symbol: string | null | undefined, exchange?: string | null): string | null {
  if (!symbol?.trim()) return null;
  const parsed = parsePublicTickerKey(symbol);
  const venue = parsed.exchange ?? (exchange?.trim() || undefined);
  const listing = listingSuffixVenue(parsed.symbol, venue) ?? { symbol: parsed.symbol, exchange: venue };
  const market = canonicalExchange(listing.exchange);
  if (!market || market === "SMART" || isUsEquityExchange(market)) return /^\d+$/.test(listing.symbol) ? null : listing.symbol;
  return `${hongKongListingCode(listing.symbol, market)}:${market}`;
}

/** Holdings as a sentence names them: "AAPL, NEM", or the first four and how many more. */
const holdingList = (holdings: readonly string[]) =>
  holdings.length > 4 ? `${holdings.slice(0, 4).join(", ")} and ${holdings.length - 4} more` : holdings.join(", ");

/** One short line: none of the companies looked up reports in the window, or the holdings have none on record. */
export function rippleEmptyText({ holdings, checked, secondHop = false }: { holdings: readonly string[]; checked: number; secondHop?: boolean }): string {
  const list = holdingList(holdings);
  if (secondHop) return `No company two hops from ${list} reports in the next ${RIPPLE_DAYS} days.`;
  if (!checked) return `No listed customer, supplier or partner of ${list} is on record.`;
  return `No customer, supplier or partner of ${list} reports in the next ${RIPPLE_DAYS} days.`;
}

const DIRECT_ROLES: ReadonlySet<string> = new Set<RippleLink>(["customer", "supplier", "partner"]);
const LINK_ORDER: Record<RippleLink, number> = { customer: 0, supplier: 1, partner: 2 };

/** A company the holding is linked with directly, from every row that names it. */
interface RippleCounterparty {
  listing: string;
  entity: SupplyEntity;
  link: RippleLink;
  /** The row with the disclosed share of revenue: the latest period, then the larger share. */
  share: SupplyRow | null;
}

/** A period as shares are ordered by it: by its date or year, and one with no year (`null-Q4`, `ongoing`) before any that has one. */
const periodOrder = (period: string) => /^[1-9]\d{3}\b/.test(period) ? period : "";
const betterShare = (row: SupplyRow, current: SupplyRow | null) => {
  if (!current) return true;
  const next = periodOrder(row.period), held = periodOrder(current.period);
  return next > held || (next === held && row.pctOfRevenue! > current.pctOfRevenue!);
};

/**
 * Merges rows that name one company into one, by the listing they resolve to:
 * a company named in several roles, periods or sources, or the same issuer
 * filed under two ids. Its link is the role its share of revenue is disclosed
 * in, else customer, then supplier, then partner.
 */
function mergeByListing(counterparties: readonly RippleCounterparty[]): RippleCounterparty[] {
  const merged = new Map<string, RippleCounterparty>();
  for (const next of counterparties) {
    const current = merged.get(next.listing);
    if (!current) { merged.set(next.listing, next); continue; }
    const share = next.share && betterShare(next.share, current.share) ? next.share : current.share;
    const link = share ? share.role as RippleLink : LINK_ORDER[next.link] < LINK_ORDER[current.link] ? next.link : current.link;
    merged.set(next.listing, { ...current, link, share });
  }
  return [...merged.values()];
}

/**
 * Every listed customer, supplier and partner a holding has in its supply
 * chain, in its own disclosures (`says`) and in others' that name it
 * (`names`), one per company. Anonymous customers and group concentrations
 * have no listing; the holding itself, under any of its listings, is left out.
 */
function rippleCounterparties(holding: string, chain: SupplyChainPayload): RippleCounterparty[] {
  const self = rippleListing(holding);
  const found: RippleCounterparty[] = [];
  for (const row of [...chain.says, ...chain.names]) {
    const entity = row.counterparty;
    const listing = rippleListing(entity.ticker, entity.exchange);
    if (!DIRECT_ROLES.has(row.role) || !listing || entity.aggregate || entity.anonymous || listing === self || entity.id === chain.entity?.id) continue;
    const share = row.pctBasis === "revenue" && row.pctOfRevenue != null ? row : null;
    found.push({ listing, entity, link: row.role as RippleLink, share });
  }
  return mergeByListing(found);
}

/** The listings the calendar is asked about: every holding's direct counterparties. */
export function rippleCompanyListings(chains: ReadonlyMap<string, SupplyChainPayload>): string[] {
  return [...new Set([...chains].flatMap(([holding, chain]) => rippleCounterparties(holding, chain).map((counterparty) => counterparty.listing)))];
}

/**
 * Each listing's soonest report in the window, by the listing it is filed
 * under and every other line the calendar names for its company (0939:HKEX
 * finds China Construction Bank's 601939:SSE report). Never by a bare code.
 */
function nextReports(reports: readonly EarningsCalendarReport[]) {
  const next = new Map<string, EarningsCalendarReport>();
  for (const report of reports) {
    for (const line of [report.symbol, ...report.listings ?? []]) {
      const key = rippleListing(line);
      const current = key ? next.get(key) : undefined;
      if (key && (!current || report.date < current.date)) next.set(key, report);
    }
  }
  return next;
}

const byShare = (a: Pick<RippleRow, "pctOfRevenue">, b: Pick<RippleRow, "pctOfRevenue">) => (b.pctOfRevenue ?? -1) - (a.pctOfRevenue ?? -1);

/**
 * The holdings' direct customers, suppliers and partners that report in the
 * window, one row per holding and company, matched to the calendar by
 * listing: soonest first, then the larger disclosed share, those without one
 * after. Two listings of one company that the calendar dates by one report
 * are one row.
 */
export function projectRipple(chains: ReadonlyMap<string, SupplyChainPayload>, reports: readonly EarningsCalendarReport[]): RippleRow[] {
  const next = nextReports(reports);
  const rows: RippleRow[] = [];
  for (const [symbol, chain] of chains) {
    const holding = rippleListing(symbol) ?? symbol.toUpperCase();
    const holdingReport = next.get(holding);
    const byReport = new Map<EarningsCalendarReport, RippleCounterparty[]>();
    for (const counterparty of rippleCounterparties(symbol, chain)) {
      const report = next.get(counterparty.listing);
      if (report && report !== holdingReport) byReport.set(report, [...byReport.get(report) ?? [], counterparty]);
    }
    for (const [report, found] of byReport) {
      const [merged] = mergeByListing(found.map((counterparty) => ({ ...counterparty, listing: report.symbol })));
      const { share, link, entity } = merged!;
      // The listing SPLC names, the calendar's own where it is one of them.
      const company = found.find((counterparty) => counterparty.listing === rippleListing(report.symbol))?.listing ?? found[0]!.listing;
      rows.push({ id: `${holding}:${company}`, company, companyName: report.name ?? entity.name, link, date: report.date, timing: report.timing,
        averageMove: report.averageReports >= MIN_AVERAGE_REPORTS ? report.averageMove : null, holding,
        pctOfRevenue: share?.pctOfRevenue ?? null, revenueOf: share ? rippleListing(share.reportingEntity.ticker, share.reportingEntity.exchange) ?? share.reportingEntity.name : null,
        pctScope: share?.pctScope ?? null, period: share ? knownSupplyPeriod(share.period) : null, holdingDate: holdingReport?.date ?? null });
    }
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date) || byShare(a, b) || LINK_ORDER[a.link] - LINK_ORDER[b.link]
    || a.holding.localeCompare(b.holding) || a.company.localeCompare(b.company));
}

/** One hop of a two-hop route, with the share the reporting company's filing discloses. */
export interface RippleHop {
  /** Whose figure it is: the reporting company. */
  owner: string;
  pct: number | null;
  basis: SupplyRow["pctBasis"];
  scoped: boolean;
}

export interface SecondHopRow extends Omit<RippleRow, "link" | "pctOfRevenue" | "revenueOf" | "pctScope" | "period"> {
  link: "customer" | "supplier";
  /** The company between the holding and the one that reports. */
  via: string;
  viaName: string;
  /** Holding to via, then via to the company. */
  hops: [RippleHop, RippleHop];
  /** Chained estimate along the route, when every hop's figure is compatible. */
  exposure: string | null;
}

const entityLabel = (entity: SupplyEntity) => rippleListing(entity.ticker, entity.exchange) ?? entity.name;

interface SecondHopLink { holding: string; listing: string; company: SupplyEntity; via: SupplyEntity; link: "customer" | "supplier"; path: GraphPath; graph: GraphPayload }

/**
 * Companies two disclosed hops from each holding: a supplier's supplier
 * (upstream) or a customer's customer (downstream). Anyone the holding already
 * has a direct link with, in its disclosures or in the graph, is hop 1 and is
 * left out, by listing and by entity. One row per holding and company: the
 * higher-scoring route when both directions reach it.
 */
export function secondHopLinks(chains: ReadonlyMap<string, SupplyChainPayload>, graphs: ReadonlyMap<string, GraphPayload>): SecondHopLink[] {
  const result: SecondHopLink[] = [];
  for (const [holding, graph] of graphs) {
    const chain = chains.get(holding);
    const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
    const reaches = [...graph.upstream, ...graph.downstream];
    const directEntities = [...[...chain?.says ?? [], ...chain?.names ?? []].map((row) => row.counterparty),
      ...reaches.filter((reach) => reach.hops === 1).flatMap((reach) => nodes.get(reach.entityId) ?? [])];
    const direct = new Set([rippleListing(holding), ...directEntities.map((entity) => rippleListing(entity.ticker, entity.exchange))].filter(Boolean));
    const directIds = new Set([chain?.entity?.id, graph.entity?.id, ...directEntities.map((entity) => entity.id)].filter(Boolean));
    const best = new Map<string, SecondHopLink>();
    for (const reach of reaches) {
      const path = reach.shortestPath;
      const company = nodes.get(reach.entityId);
      const via = nodes.get(path.nodeIds[1] ?? "");
      const listing = company && rippleListing(company.ticker, company.exchange);
      if (reach.hops !== 2 || path.hops !== 2 || !company || !via || !listing || company.aggregate || direct.has(listing) || directIds.has(company.id)) continue;
      const current = best.get(listing);
      if (!current || path.score > current.path.score) best.set(listing, { holding, listing, company, via, link: reach.direction === "upstream" ? "supplier" : "customer", path, graph });
    }
    result.push(...best.values());
  }
  return result;
}

function hopShare(graph: GraphPayload, linkId: string): RippleHop {
  const link = graph.links.find((entry) => entry.id === linkId);
  const evidence = link?.evidence.find((item) => item.id === link.primaryEvidenceId);
  return { owner: evidence ? entityLabel(evidence.reporter) : MISSING_VALUE, pct: evidence?.pctOfRevenue ?? null, basis: evidence?.pctBasis ?? null, scoped: !!evidence?.pctScope };
}

/** `30% of TSM`, `12% of AVGO purchases`, or `--` where the filing names the link without a figure. */
export function hopLabel(hop: RippleHop) {
  if (hop.pct == null) return MISSING_VALUE;
  return `${hop.pct}%${hop.scoped ? "*" : ""} of ${hop.owner}${hop.basis && hop.basis !== "revenue" ? ` ${hop.basis}` : ""}`;
}

/**
 * The two-hop companies that report in the window. A company whose report
 * the holding's own or a direct counterparty's listing already finds (its
 * other line) is one hop away, on the 1 hop tab.
 */
export function projectSecondHop(chains: ReadonlyMap<string, SupplyChainPayload>, graphs: ReadonlyMap<string, GraphPayload>, reports: readonly EarningsCalendarReport[]): SecondHopRow[] {
  const next = nextReports(reports);
  const rows: SecondHopRow[] = [];
  const oneHop = new Map([...chains].map(([holding, chain]) => [holding,
    new Set([rippleListing(holding), ...rippleCounterparties(holding, chain).map((counterparty) => counterparty.listing)].map((listing) => next.get(listing ?? "")))]));
  for (const { holding, listing, company, via, link, path, graph } of secondHopLinks(chains, graphs)) {
    const report = next.get(listing);
    if (!report || oneHop.get(holding)?.has(report)) continue;
    const holdingListing = rippleListing(holding) ?? holding.toUpperCase();
    rows.push({ id: `${holdingListing}:${link}:2:${listing}`, company: listing, companyName: report.name ?? company.name, link, date: report.date, timing: report.timing,
      averageMove: report.averageReports >= MIN_AVERAGE_REPORTS ? report.averageMove : null, holding: holdingListing, holdingDate: next.get(holdingListing)?.date ?? null,
      via: entityLabel(via), viaName: via.name, hops: [hopShare(graph, path.linkIds[0]!), hopShare(graph, path.linkIds[1]!)],
      exposure: path.exposure ? exposureLabel(path, graph) : null });
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date) || a.holding.localeCompare(b.holding) || a.company.localeCompare(b.company));
}
