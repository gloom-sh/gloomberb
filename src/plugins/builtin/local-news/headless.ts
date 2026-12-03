import type { HeadlessPaneDefinition } from "../../../types/plugin";
import { argumentText } from "../shared/headless-options";
import { fetchAltLocalNews } from "./client";
import { formatNewsDate } from "./model";

export const localNewsHeadless: HeadlessPaneDefinition<"bundle"> = {
  shape: "bundle",
  freshness: { dataset: true },
  argument: {
    kind: "free-text",
    optional: true,
    placeholder: "Keyword or ticker",
    description: "Optional search query or ticker to filter Asian local financial press headlines.",
  },
  options: [
    { key: "country", type: "string", description: "Optional 2-letter ISO market filter (JP, KR, CN, HK, TW, IN, SG, AU, ID, TH, MY, VN, PH)." },
  ],
  discovery: {
    aliases: ["LNEWS"],
    dataRequirements: ["Local-language Pan-Asia financial press headlines"],
    limitations: ["Free preview shows the 15 latest headlines; Pro unlocks full search and archives."],
  },
  describe: "Pan-Asia local-language financial press across 13 markets with English translations",
  async load(args, ctx) {
    const query = argumentText(args.argument).trim();
    const country = typeof args.options.country === "string" ? args.options.country.trim().toUpperCase() : undefined;
    const payload = await fetchAltLocalNews(
      { ...(query ? { q: query } : {}), ...(country ? { country } : {}), limit: 80 },
      ctx.apiClient,
    );
    return {
      sections: [
        {
          title: "Local financial press",
          columns: [
            { key: "publishedAt", header: "Date", format: (v) => formatNewsDate(typeof v === "string" ? v : "") },
            { key: "country", header: "Mkt" },
            { key: "symbol", header: "Ticker" },
            { key: "title", header: "Headline" },
            { key: "language", header: "Lang" },
          ],
          rows: payload.items.map((item) => ({
            publishedAt: item.publishedAt,
            country: item.country,
            symbol: item.symbol,
            title: item.title,
            language: item.language,
            url: item.url,
          })),
          empty: "No local financial press stories matched this filter.",
        },
      ],
      freshness: { source: "Local financial press", status: "not-a-feed" as const, basis: "published articles", oldest: null },
      complete: payload.locked === 0,
      metadata: { asOf: payload.asOf, total: payload.total, locked: payload.locked },
    };
  },
};
