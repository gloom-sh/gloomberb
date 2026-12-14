import { apiClient } from "../../../../api-client";
import type { SeriesDefinition } from "../../../../series/types";
import { isNullableCalendarDay } from "../../../../utils/guards";

export async function macroPoints(client: Pick<typeof apiClient, "getCloudMacroSeries">, id: string, unit: string, signal?: AbortSignal) {
  const data = await client.getCloudMacroSeries(id, signal);
  if (data?.id !== id || data.unit !== unit || !Array.isArray(data.points) || !data.points.length
    || data.points.some((point, index) => !point || !point.date || !isNullableCalendarDay(point.date)
      || !Number.isFinite(point.value) || (index > 0 && point.date <= data.points[index - 1]!.date))) {
    throw new Error(`No valid observations for ${id}.`);
  }
  return data.points;
}

export function macroSeries(id: string, name: string, unit: string, publisher: string, keywords: string, frequency: SeriesDefinition["frequency"] = "monthly"): SeriesDefinition {
  return {
    id: `macro:${id}`, name, unit, publisher, frequency,
    group: /-(cpi|ppi)-yoy$/.test(id) ? "Inflation" : frequency === "daily" ? "Rates" : "Economy",
    tags: [id.slice(0, 2), ...keywords.split(" "), ...(name.endsWith("y/y") ? ["yoy", "year over year"] : [])],
    load: async ({ signal }) => ({
      points: await macroPoints(apiClient, id, unit, signal),
      attribution: { source: publisher, publisher },
    }),
  };
}

const monthly = macroSeries;

export const ASIA_MACRO_SERIES: readonly SeriesDefinition[] = [
  monthly("cn-ppi-yoy", "China PPI y/y", "%", "NBS", "producer price index"),
  monthly("cn-pmi", "China official manufacturing PMI", "index", "NBS", "purchasing managers index"),
  monthly("cn-non-mfg-pmi", "China official non-manufacturing PMI", "index", "NBS", "purchasing managers index services construction"),
  monthly("cn-retail", "China retail sales", "billion CNY", "NBS", "consumer goods"),
  monthly("cn-retail-yoy", "China retail sales y/y", "%", "NBS", "consumer goods"),
  monthly("cn-retail-ytd-yoy", "China retail sales YTD y/y", "%", "NBS", "consumer goods"),
  monthly("cn-output-yoy", "China industrial output y/y", "%", "NBS", "industrial production value added"),
  monthly("cn-output-ytd-yoy", "China industrial output YTD y/y", "%", "NBS", "industrial production value added"),
  monthly("cn-fai-yoy", "China fixed asset investment y/y", "%", "NBS", "FAI"),
  monthly("cn-fai-ytd", "China fixed asset investment YTD", "billion CNY", "NBS", "FAI"),
  monthly("cn-confidence", "China consumer confidence index", "index", "NBS", "sentiment"),
  monthly("cn-exports", "China goods exports", "million USD", "General Administration of Customs", "trade GACC"),
  monthly("cn-imports", "China goods imports", "million USD", "General Administration of Customs", "trade GACC"),
  monthly("cn-trade-balance", "China goods trade balance", "million USD", "General Administration of Customs", "GACC"),
  monthly("cn-m1", "China M1 money supply", "billion CNY", "PBOC", "narrow money"),
  monthly("cn-m2", "China M2 money supply", "billion CNY", "PBOC", "broad money"),
  monthly("cn-m1-yoy", "China M1 money supply y/y", "%", "PBOC", "narrow money"),
  monthly("cn-m2-yoy", "China M2 money supply y/y", "%", "PBOC", "broad money"),
  monthly("cn-loans", "China new RMB loans", "billion CNY", "PBOC", "bank lending credit"),
  monthly("cn-tsf", "China new total social financing (TSF)", "billion CNY", "PBOC", "aggregate financing real economy credit"),
  monthly("cn-new-homes", "China 70-city new home prices (Jan 2018=100)", "index", "NBS", "property housing index"),
  monthly("cn-resale-homes", "China 70-city second-hand home prices (Jan 2018=100)", "index", "NBS", "property housing resale index"),
  monthly("cn-home-sales", "China commercial housing sales", "billion CNY", "NBS", "property real estate"),
  monthly("cn-property-ytd", "China property development investment YTD", "billion CNY", "NBS", "real estate"),
  monthly("hk-home-prices", "Hong Kong private home prices", "index", "Rating and Valuation Department", "RVD property residential index"),
  monthly("hk-home-rents", "Hong Kong private home rents", "index", "Rating and Valuation Department", "RVD property residential index"),
  monthly("hk-office-rents", "Hong Kong office rents", "index", "Rating and Valuation Department", "RVD property index"),
  monthly("hk-retail-prices", "Hong Kong retail property prices", "index", "Rating and Valuation Department", "RVD index"),
  monthly("hk-retail-rents", "Hong Kong retail property rents", "index", "Rating and Valuation Department", "RVD index"),
  monthly("hk-home-sales", "Hong Kong residential sale agreements", "count", "Land Registry", "property home sales"),
  monthly("hk-mortgages", "Hong Kong new mortgage applications", "count", "HKMA", "property residential loans"),
  monthly("hk-mortgage-ltv", "Hong Kong new mortgage average LTV", "%", "HKMA", "property loan to value"),
  monthly("hk-mortgage-delinquency", "Hong Kong mortgage delinquency ratio", "%", "HKMA", "property"),
  monthly("hk-retail", "Hong Kong retail sales value", "million HKD", "C&SD", "consumer demand"),
  monthly("hk-retail-volume", "Hong Kong retail sales volume index", "index", "C&SD", "consumer demand"),
  monthly("sg-retail-index", "Singapore retail sales index", "index", "SingStat", "consumer demand"),
  monthly("sg-retail", "Singapore retail sales value", "million SGD", "SingStat", "consumer demand"),
  monthly("sg-online-retail", "Singapore online share of retail sales", "%", "SingStat", "ecommerce"),
  monthly("sg-food-index", "Singapore food and beverage services index", "index", "SingStat", "F&B demand"),
  monthly("sg-food", "Singapore food and beverage sales", "million SGD", "SingStat", "F&B demand"),
  monthly("sg-online-food", "Singapore online share of food and beverage sales", "%", "SingStat", "F&B demand"),
  monthly("sg-output", "Singapore industrial production index", "index", "Singapore Economic Development Board", "EDB manufacturing output"),
  monthly("sg-nodx", "Singapore non-oil domestic exports", "thousand SGD", "Enterprise Singapore", "NODX trade"),
  monthly("sg-loans", "Singapore bank loans to residents", "million SGD", "MAS", "credit"),
  monthly("jp-exports", "Japan goods exports", "million JPY", "Japan Ministry of Finance", "trade"),
  monthly("jp-imports", "Japan goods imports", "million JPY", "Japan Ministry of Finance", "trade"),
  monthly("jp-trade-balance", "Japan goods trade balance", "million JPY", "Japan Ministry of Finance", "customs"),
  monthly("kr-exports", "South Korea goods exports", "USD", "Korea Customs Service", "trade"),
  monthly("kr-imports", "South Korea goods imports", "USD", "Korea Customs Service", "trade"),
  monthly("kr-sentiment", "South Korea composite consumer sentiment index", "index", "Bank of Korea", "CCSI BOK confidence"),
  monthly("tw-exports", "Taiwan goods exports", "million USD", "Taiwan Ministry of Finance", "trade"),
  monthly("tw-imports", "Taiwan goods imports", "million USD", "Taiwan Ministry of Finance", "trade"),
  monthly("tw-trade-balance", "Taiwan goods trade balance", "million USD", "Taiwan Ministry of Finance", "customs"),
];
