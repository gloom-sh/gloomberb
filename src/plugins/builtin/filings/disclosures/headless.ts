import type { CloudDisclosureCategory } from "../../../../api-client/disclosures";
import type { HeadlessPaneColumn, HeadlessPaneDefinition } from "../../../../types/plugin";
import { clampLimit, enumOption, intOption, REPORT_ROWS } from "../../shared/headless-options";
import {
  DISCLOSURE_CATEGORY_LABELS,
  DISCLOSURE_CATEGORY_OPTIONS,
  DISCLOSURE_MARKET_OPTIONS,
  formatDisclosureLocalTime,
  PAN_ASIA_VALUE,
} from "./model";

const COLUMNS: HeadlessPaneColumn[] = [
  { key: "releasedLocal", header: "Released" },
  { key: "listingKey", header: "Listing" },
  { key: "companyName", header: "Company" },
  { key: "categoryLabel", header: "Category" },
  { key: "headline", header: "Disclosure" },
  { key: "publisher", header: "Source" },
  { key: "url", header: "URL" },
];

export const disclosuresHeadless: HeadlessPaneDefinition<"rows"> = {
  shape: "rows",
  freshness: {
    source: "Pan-Asia & US exchange disclosure feeds",
    status: "not-a-feed",
    basis: "exchange releases",
  },
  argument: {
    kind: "free-text",
    optional: true,
    description: "Optional country code (HK, JP, CN, VN, ID, PH, SG, KR, TW, TH, MY, MN, UZ, LK, KZ, US) or comma-separated tickers.",
  },
  options: [
    enumOption(
      "market",
      DISCLOSURE_MARKET_OPTIONS.map(({ value, label }) => ({ value, label })),
      { defaultValue: PAN_ASIA_VALUE, description: "Region or country filter." },
    ),
    enumOption(
      "category",
      DISCLOSURE_CATEGORY_OPTIONS.map(({ value, label }) => ({ value, label })),
      { defaultValue: "all", description: "Fundamental disclosure category." },
    ),
    { key: "symbols", type: "string", description: "Comma-separated tickers (e.g. 7203:JPX,0700:HKEX,FPT:HOSE)." },
    { key: "search", type: "string", description: "Filter by headline or company name." },
    { key: "routine", type: "boolean", defaultValue: false, description: "Include routine administrative filings." },
    intOption("limit", { shot: REPORT_ROWS, defaultValue: 50, description: "Number of rows (1 to 200)." }),
  ],
  discovery: {
    aliases: ["DISC", "FIL"],
    dataRequirements: ["Gloom Cloud live exchange disclosures"],
    limitations: ["Covers HK, JP, CN, SG, ID, VN, PH, KR, TW, TH, MY, MN, UZ, LK, KZ and US SEC filings."],
  },
  describe: "Live multi-ticker Pan-Asia and US exchange disclosures with English translation and AI summaries",
  async load(args, ctx) {
    const arg = typeof args.argument === "string" ? args.argument.trim() : "";
    const marketOpt = typeof args.options.market === "string" ? args.options.market : PAN_ASIA_VALUE;
    const categoryOpt = typeof args.options.category === "string" ? args.options.category : "all";
    const symbolsOpt = typeof args.options.symbols === "string" ? args.options.symbols : "";
    const searchOpt = typeof args.options.search === "string" ? args.options.search : "";
    const includeRoutine = args.options.routine === true;
    const limit = clampLimit(Number(args.options.limit) || 50, 50, 200);

    const upperArg = arg.toUpperCase();
    const isCountryArg = DISCLOSURE_MARKET_OPTIONS.some((o) => o.value === upperArg);
    const effectiveMarket = isCountryArg ? upperArg : marketOpt;
    const effectiveSymbols = symbolsOpt
      ? symbolsOpt.split(",").map((s) => s.trim()).filter(Boolean)
      : arg && !isCountryArg
        ? arg.split(",").map((s) => s.trim()).filter(Boolean)
        : undefined;

    const payload = await ctx.apiClient.getCloudDisclosures({
      ...(effectiveMarket === PAN_ASIA_VALUE
        ? { panAsia: true }
        : effectiveMarket !== "all"
          ? { countries: [effectiveMarket] }
          : {}),
      ...(effectiveSymbols?.length ? { symbols: effectiveSymbols } : {}),
      ...(categoryOpt !== "all" ? { categories: [categoryOpt as CloudDisclosureCategory] } : {}),
      includeRoutine,
      ...(searchOpt.trim() ? { q: searchOpt.trim() } : {}),
      limit,
    });

    return {
      columns: COLUMNS,
      rows: payload.items.map((item) => ({
        id: item.id,
        releasedLocal: formatDisclosureLocalTime(item),
        publishedAt: item.publishedAt,
        listingKey: item.listingKey,
        companyName: item.companyName,
        category: item.category,
        categoryLabel: DISCLOSURE_CATEGORY_LABELS[item.category] ?? item.category,
        headline: item.titleEn?.trim() || item.title,
        originalTitle: item.title,
        publisher: item.publisher,
        summary: item.summaryEn,
        url: item.url,
      })),
      metadata: {
        asOf: payload.retrievedAt,
        latestId: payload.latestId,
        marketCount: payload.markets.length,
      },
    };
  },
};
