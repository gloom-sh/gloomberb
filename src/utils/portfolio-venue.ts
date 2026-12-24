import { canonicalExchange, isUsEquityExchange, isUsOtcVenue } from "./exchanges";

/** A broker route says nothing about the listing venue. Keep market-wide
 * labels as constraints without narrowing them to one exchange. */
export function portfolioVenue(value?: string | null): string {
  const code = value?.trim().toUpperCase() ?? "";
  if (["SMART", "AUTO", "BEST", "ROUTED", "SMARTROUTING", "SMART ROUTING", "N/A", "UNKNOWN", "-"].includes(code)) return "";
  if (["US", "USA", "UNITED STATES"].includes(code)) return "US";
  if (["CN", "CHINA", "MAINLAND CHINA"].includes(code)) return "CN";
  if (["HK", "HONG KONG"].includes(code)) return "HKEX";
  if (["SH", "SHG", "SS"].includes(code)) return "SSE";
  if (code === "SZ") return "SZSE";
  return canonicalExchange(code);
}

export function compatibleVenues(left?: string | null, right?: string | null): boolean {
  const a = portfolioVenue(left);
  const b = portfolioVenue(right);
  if (!a || !b || a === b) return true;
  const includes = (market: string, venue: string) => market === "US" ? isUsEquityExchange(venue) || isUsOtcVenue(venue)
    : market === "CN" && ["SSE", "SZSE", "BJSE"].includes(venue);
  return includes(a, b) || includes(b, a);
}
