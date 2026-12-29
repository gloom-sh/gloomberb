import { parseExplicitVenueQuery } from "./ranking";
import { canonicalExchange } from "../../utils/exchanges";
import { logFailure } from "../../utils/log-failure";
import { foldTypedText } from "../../utils/typed-text";
import { isCounterName, readEquityNames, type EquityMatches, type MainlandListing, type HongKongListing } from "./mainland-names";
import { exchangeNameDirectory } from "./name-directories";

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

/**
 * Whether a name asks for an HKEX RMB line. The published marker (腾讯控股-R) always does. Run on to the name
 * (腾讯控股R), it does only for a company the directory lists with one, as another name can end in the same letters.
 * A directory that cannot be read rules nothing out.
 */
export async function namesCounter(raw: string): Promise<boolean> {
  if (!isCounterName(raw)) return false;
  const name = foldTypedText(raw).replace(/[\s_]+/g, "").replace(/(?::[a-z]+|\.(?:hk|ss|sh|sz))+$/i, "");
  if (/-[a-z]*r$/i.test(name)) return true;
  try {
    return (await readListingNames(name.replace(/(?:sw|w)?r$/i, "R"), { required: true }))?.compactCounter === true;
  } catch {
    return true;
  }
}

/** A failed chunk cannot rule out ambiguous names when choosing a listing for a collection. */
export async function readListingNames(raw: string, { required = false } = {}): Promise<ListingMatches | null> {
  // Reuse the provider search parser for spaces and repeated equivalent venue qualifiers.
  const explicit = parseExplicitVenueQuery(raw);
  const input = explicit ? explicit.baseQuery + ":" + explicit.typedCode : raw;
  const query = fundQuery(input);
  if (!query) return readEquityNames(input, required);
  const stockNames = !query.text.includes("ETF") && !/^\d+$/.test(query.text) ? readEquityNames(input, required) : null;
  const directory = exchangeNameDirectory().catch((error) => {
    if (required) throw error;
    logFailure("tickers-search", "Could not load exchange fund names")(error);
    return null;
  });
  const [chunk, stocks] = await Promise.all([directory, stockNames]);
  const funds = chunk?.findFunds(query);
  if (!funds) return stockNames ? stocks : readEquityNames(input, required);
  if (!stocks) return funds;
  // A published short name can also be a company or sector name (银行).
  return { ...funds, exact: false, listings: [...funds.listings, ...stocks.listings] };
}
