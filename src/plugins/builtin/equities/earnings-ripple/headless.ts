import { MISSING_VALUE } from "../../../../utils/format";
import type { HeadlessPaneDefinition } from "../../../../types/plugin";
import { fetchEarningsCalendar } from "../earnings/client";
import { fetchSupplyChain } from "../../alt-data/supply-chain/client";
import { fetchSupplyGraph } from "../../alt-data/supply-chain/graph-client";
import { loadRipple } from "./client";
import { hopLabel, RIPPLE_LINK_LABELS, rippleEmptyText } from "./model";

const percent = (value: unknown) => typeof value === "number" ? `${(value * 100).toFixed(1)}%` : MISSING_VALUE;

export const earningsRippleHeadless: HeadlessPaneDefinition<"bundle"> = {
  shape: "bundle",
  freshness: { source: "SEC filings and Gloom Cloud", status: "not-a-feed", basis: "filings and earnings calendar" },
  argument: { kind: "symbol-list", placeholder: "tickers", description: "Holdings to check against their customers', suppliers' and partners' report dates.", minimum: 1, maximum: 60 },
  options: [{ key: "tab", type: "enum", settingKey: "tab", defaultValue: "direct", values: [{ value: "direct", label: "1 hop" }, { value: "two-hop", label: "2 hops" }],
    description: "Direct customers, suppliers and partners, or also companies two hops away (Pro)." }],
  describe: (args) => `RIPL ${args.symbols.join(", ")}`,
  discovery: { screenshotReadiness: "live-dom", limitations: ["Every listed customer, supplier and partner in each holding's supply chain, as SPLC shows them, with the share of revenue where one is disclosed; a listing abroad only where the earnings calendar dates its report (Hong Kong, China A and Singapore).",
    "Two hops: a supplier's supplier or a customer's customer from the supply chain graph, read from filings, company announcements and calls only, Pro only; companies already one hop away are left out."] },
  async load(args, ctx) {
    const secondHop = args.options.tab === "two-hop";
    const snapshot = await loadRipple(args.symbols, {
      supplyChain: (symbol) => fetchSupplyChain(symbol, ctx.apiClient),
      calendar: (query) => fetchEarningsCalendar(query, ctx.apiClient),
      graph: (symbol, options) => fetchSupplyGraph(symbol, options, "", ctx.apiClient),
    }, undefined, { secondHop });
    ctx.signal.throwIfAborted();
    const second = snapshot.secondHop;
    // Holdings whose disclosures could not be read are reported as failures, never as searched.
    const searched = args.symbols.map((symbol) => symbol.toUpperCase()).filter((symbol) => !snapshot.failures.some((failure) => failure.symbol === symbol));
    const empty = (secondHop: boolean) => searched.length ? { empty: rippleEmptyText({ holdings: searched, checked: snapshot.checked, secondHop }) } : {};
    return {
      sections: [{ title: `Customers, suppliers and partners reporting ${snapshot.from} to ${snapshot.to}`, ...empty(false), columns: [
        { key: "date", header: "Date" }, { key: "timing", header: "Time" }, { key: "company", header: "Reports" }, { key: "link", header: "Link" },
        { key: "holding", header: "Holding" }, { key: "pctOfRevenue", header: "Revenue %" }, { key: "revenueOf", header: "Of" }, { key: "averageMove", header: "Avg move", format: percent },
        { key: "holdingDate", header: "Holding reports" }, { key: "period", header: "Filing period" },
      ], rows: snapshot.rows.map((row) => ({ ...row, timing: row.timing?.toUpperCase() ?? null, link: RIPPLE_LINK_LABELS[row.link] })) },
      ...(second && !second.locked ? [{ title: `Two hops away, reporting ${snapshot.from} to ${snapshot.to}`, ...empty(true), columns: [
        { key: "date", header: "Date" }, { key: "timing", header: "Time" }, { key: "company", header: "Reports" }, { key: "link", header: "Link" },
        { key: "via", header: "Via" }, { key: "holding", header: "Holding" }, { key: "hop1", header: "Holding to via" }, { key: "hop2", header: "Via to company" },
        { key: "exposure", header: "Estimated exposure" }, { key: "averageMove", header: "Avg move", format: percent }, { key: "holdingDate", header: "Holding reports" },
      ], rows: second.rows.map((row) => ({ ...row, timing: row.timing?.toUpperCase() ?? null, link: row.link === "customer" ? "customer's customer" : "supplier's supplier",
        hop1: hopLabel(row.hops[0]), hop2: hopLabel(row.hops[1]) })) }] : []),
      ],
      complete: snapshot.failures.length === 0 && snapshot.truncated.length === 0 && !second?.locked && !second?.failures.length && !second?.truncated.length,
      unavailableSymbols: snapshot.failures.map((failure) => failure.symbol),
      // Same wording as SPLC: the preview's cut hides relationships, it does not mean there are none.
      errors: [...snapshot.failures.map((failure) => `${failure.symbol}: ${failure.error}`),
        ...(snapshot.truncated.length ? ["Additional relationships need Gloom Pro"] : []),
        ...(second?.locked ? ["Companies two hops away need Gloom Pro"] : []),
        ...(second?.failures ?? []).map((failure) => `${failure.symbol} graph: ${failure.error}`),
        // As SPLC words it: the graph stopped at a limit, so companies two hops away may be missing.
        ...(second?.truncated ?? []).map(({ symbol, reasons }) => `${symbol}: ${reasons.length
          ? `Graph search incomplete: ${reasons.join(", ").replaceAll("_", " ")}` : "Graph results are truncated"}`)],
      metadata: { from: snapshot.from, to: snapshot.to, truncated: snapshot.truncated, ...(second ? { twoHopTruncated: second.truncated.map(({ symbol }) => symbol) } : {}),
        unit: "percent of the reporting company's revenue, as its filing discloses it", methodology: "docs/research-data.md#earnings-ripple" },
    };
  },
};
