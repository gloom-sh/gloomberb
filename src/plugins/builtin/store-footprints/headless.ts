import type { HeadlessPaneDefinition } from "../../../types/plugin";
import { argumentText } from "../shared/headless-options";
import { fetchAltStores } from "./client";
import { formatRating, formatSignedDelta, formatStoreCount } from "./model";

export const storeFootprintsHeadless: HeadlessPaneDefinition<"bundle"> = {
  shape: "bundle",
  freshness: { dataset: true },
  argument: {
    kind: "free-text",
    optional: true,
    placeholder: "Ticker or brand",
    description: "Ticker or brand name to inspect store footprints, or omit for the market board.",
  },
  options: [
    { key: "country", type: "string", description: "Optional 2-letter ISO market filter (e.g. JP, HK, CN, KR, IN)." },
  ],
  discovery: {
    aliases: ["STORES"],
    dataRequirements: ["Physical store footprints and branch locations"],
    limitations: ["Free preview shows the top 15 brands or branches; Pro unlocks full store lists."],
  },
  describe: "Physical store footprint counts, 30-day net openings, and branch directories",
  async load(args, ctx) {
    const query = argumentText(args.argument).trim();
    const country = typeof args.options.country === "string" ? args.options.country.trim().toUpperCase() : undefined;
    const payload = await fetchAltStores(
      { ...(query ? { q: query } : {}), ...(country ? { country } : {}), limit: 80 },
      ctx.apiClient,
    );
    const freshness = { source: "Tracked store footprints", status: "not-a-feed" as const, basis: "observed locations", oldest: null };
    if (payload.mode === "entity" && payload.entity) {
      return {
        sections: [
          {
            title: `${payload.entity.name} branches`,
            columns: [
              { key: "name", header: "Branch" },
              { key: "country", header: "Mkt" },
              { key: "city", header: "City" },
              { key: "status", header: "Status" },
              { key: "rating", header: "Rating", align: "right", format: (v) => formatRating(typeof v === "number" ? v : null) },
              { key: "firstSeenDate", header: "First Seen" },
              { key: "lastSeenDate", header: "Last Seen" },
            ],
            rows: payload.branches.map((b) => ({ ...b })),
            empty: "No branches tracked for this company yet.",
          },
        ],
        freshness,
        complete: payload.locked === 0,
        metadata: { asOf: payload.asOf, entity: payload.entity, footprint: payload.footprint, locked: payload.locked },
      };
    }
    return {
      sections: [
        {
          title: "Tracked store footprints",
          columns: [
            { key: "entityName", header: "Company / Brand" },
            { key: "primarySymbol", header: "Ticker" },
            { key: "topCountry", header: "Top Mkt" },
            { key: "totalOpen", header: "Open", align: "right", format: (v) => formatStoreCount(typeof v === "number" ? v : null) },
            { key: "listedStoreCount", header: "Listed", align: "right", format: (v) => formatStoreCount(typeof v === "number" ? v : null) },
            { key: "netChange30d", header: "30D Net", align: "right", format: (v) => formatSignedDelta(typeof v === "number" ? v : null) },
            { key: "avgRating", header: "Rating", align: "right", format: (v) => formatRating(typeof v === "number" ? v : null) },
            { key: "totalReviews", header: "Reviews", align: "right", format: (v) => formatStoreCount(typeof v === "number" ? v : null) },
          ],
          rows: payload.summaries.map((s) => ({ ...s })),
          empty: "No store footprints matched this filter.",
        },
      ],
      freshness,
      complete: payload.locked === 0,
      metadata: { asOf: payload.asOf, locked: payload.locked },
    };
  },
};
