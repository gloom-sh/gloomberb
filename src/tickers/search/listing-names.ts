import { parseExplicitVenueQuery } from "./ranking";
import { canonicalExchange } from "../../utils/exchanges";
import { logFailure } from "../../utils/log-failure";
import { foldTypedText } from "../../utils/typed-text";
import { readEquityNames, type EquityMatches, type MainlandListing, type HongKongListing } from "./mainland-names";

export interface FundListing extends MainlandListing {
  type: "ETF";
  manager: string;
  shortName?: string;
  former?: { name: string; notice: string };
}

interface IndexListing extends MainlandListing {
  type: "INDEX";
}

export interface ListingMatches extends Omit<EquityMatches, "listings"> {
  listings: (MainlandListing | HongKongListing | FundListing | IndexListing)[];
  fundCount?: number;
}

export interface FundQuery {
  text: string;
  exchange?: "SSE" | "SZSE";
}

export function fundQuery(raw: string): FundQuery | null {
  const input = foldTypedText(raw).toUpperCase().replace(/\s+/g, "");
  const match = /^([^:.]+)(?::([A-Z]+)|\.(SS|SH|SZ))?$/.exec(input);
  if (!match) return null;
  const text = match[1]!;
  const suffix = match[3];
  const venue = suffix ? (suffix === "SZ" ? "SZSE" : "SSE") : match[2] && canonicalExchange(match[2]);
  if (venue !== undefined && venue !== "SSE" && venue !== "SZSE") return null;
  if (text.length < 2 || text === "ETF") return null;
  if (/^\d+$/.test(text)) {
    if (!/^(?:5\d{5}|15[89]\d{3})$/.test(text)) return null;
  } else if (!/\p{Script=Han}/u.test(text) && !/^[A-Z0-9]{3,}$/.test(text)) return null;
  return { text, exchange: venue };
}

/** Keep the generated directories out of ticker resolution and collection mutations. */
export async function readListingNames(raw: string): Promise<ListingMatches | null> {
  // Reuse the provider search parser for spaces and repeated equivalent venue qualifiers.
  const explicit = parseExplicitVenueQuery(raw);
  const input = explicit ? explicit.baseQuery + ":" + explicit.typedCode : raw;
  const query = fundQuery(input);
  if (!query) return readEquityNames(input);
  const stockNames = !query.text.includes("ETF") && !/^\d+$/.test(query.text) ? readEquityNames(input) : null;
  try {
    const { findFunds } = await import("./exchange-names.chunk.js");
    const funds = findFunds(query);
    if (funds) {
      // A published short name can also be a company or sector name (银行).
      const stocks = await stockNames;
      if (!stocks) return funds;
      return { ...funds, exact: false, listings: [...funds.listings, ...stocks.listings] };
    }
  } catch (error) {
    logFailure("tickers-search", "Could not load exchange fund names")(error);
  }
  return stockNames ?? readEquityNames(input);
}
