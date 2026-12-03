import type { HeadlessPaneDefinition } from "../../../types/plugin";
import { argumentText } from "../shared/headless-options";
import { fetchAltKpis } from "./client";
import { formatKpiValue, formatPctDelta } from "./model";

export const altKpisHeadless: HeadlessPaneDefinition<"bundle"> = {
  shape: "bundle",
  freshness: { dataset: true },
  argument: {
    kind: "free-text",
    optional: true,
    placeholder: "Ticker or entity",
    description: "Optional ticker or company name to filter operational KPI and monthly SSS series.",
  },
  options: [
    { key: "country", type: "string", description: "Optional 2-letter ISO market filter (e.g. JP, KR, CN, HK, TW)." },
    { key: "metric", type: "string", description: "Optional metric key prefix filter (e.g. jp_monthly_sss_yoy_pct)." },
  ],
  discovery: {
    aliases: ["AKPI", "SSS"],
    dataRequirements: ["Operational KPI time series and monthly same-store sales"],
    limitations: ["Free preview includes up to 6 series; Pro unlocks all series and full history."],
  },
  describe: "High-frequency operational KPIs, monthly same-store sales, and tracked demand indicators",
  async load(args, ctx) {
    const query = argumentText(args.argument).trim();
    const country = typeof args.options.country === "string" ? args.options.country.trim().toUpperCase() : undefined;
    const metric = typeof args.options.metric === "string" ? args.options.metric.trim() : undefined;
    const payload = await fetchAltKpis(
      { ...(query ? { q: query } : {}), ...(country ? { country } : {}), ...(metric ? { metric } : {}), limit: 40 },
      ctx.apiClient,
    );
    return {
      sections: [
        {
          title: "Operational KPIs",
          columns: [
            { key: "entityName", header: "Entity" },
            { key: "primarySymbol", header: "Ticker" },
            { key: "metricName", header: "KPI" },
            { key: "geography", header: "Mkt" },
            { key: "frequency", header: "Freq" },
            { key: "latestValue", header: "Latest", align: "right", format: (v, row) => formatKpiValue(typeof v === "number" ? v : null, typeof row.unit === "string" ? row.unit : undefined) },
            { key: "yoyPct", header: "YoY %", align: "right", format: (v) => formatPctDelta(typeof v === "number" ? v : null) },
            { key: "latestDate", header: "As of" },
          ],
          rows: payload.series.map((s) => ({
            entityName: s.entityName,
            primarySymbol: s.primarySymbol,
            metricName: s.metricName,
            geography: s.geography,
            frequency: s.frequency,
            latestValue: s.latestValue,
            unit: s.unit,
            yoyPct: s.yoyPct,
            latestDate: s.latestDate,
          })),
          empty: "No operational KPI series matched this filter.",
        },
      ],
      freshness: { source: "Tracked operational KPIs", status: "not-a-feed" as const, basis: "observed disclosures and indicators", oldest: null },
      complete: payload.locked === 0,
      metadata: { asOf: payload.asOf, entity: payload.entity, locked: payload.locked },
    };
  },
};
