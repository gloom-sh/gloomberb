import { foldTypedText } from "../../utils/typed-text";
import { canonicalExchange, parsePublicTickerKey } from "../../utils/exchanges";
import { logFailure } from "../../utils/log-failure";

export interface MainlandListing {
  name: string;
  key: string;
  code: string;
  exchange: "SSE" | "SZSE";
}

export interface MainlandMatches {
  listings: MainlandListing[];
  exact: boolean;
}

export interface MainlandQuery {
  text: string;
  chinese: boolean;
  exchange?: MainlandListing["exchange"];
}

/** Search-only. Never pass these spellings to a ticker resolver as symbol aliases. */
export function mainlandNameQuery(raw: string): MainlandQuery | null {
  const input = foldTypedText(raw).trim().toLowerCase().replaceAll("ü", "v");
  const match = /^([\p{Script=Han}a-z*]+(?:-uw?)?)(?::(sse|szse)|\.(ss|sh|sz))?$/u.exec(input);
  if (!match) return null;
  const text = match[1]!;
  const chinese = /\p{Script=Han}/u.test(text);
  if (!chinese && /[^a-z]/.test(text)) return null;
  const suffix = match[2] ?? match[3];
  if (text.length < (chinese || suffix ? 2 : 3)) return null;
  const exchange = suffix ? (suffix.startsWith("sz") ? "SZSE" : "SSE") : undefined;
  return { text, chinese, exchange };
}

export function mainlandListingKey(symbol: string, exchange?: string): string {
  const parsed = parsePublicTickerKey(symbol);
  const suffix = /^(\d{6})\.(SS|SZ)$/.exec(parsed.symbol);
  const venue = parsed.exchange || canonicalExchange(exchange);
  if (suffix) return suffix[1] + ":" + (venue || (suffix[2] === "SS" ? "SSE" : "SZSE"));
  return parsed.symbol + ":" + venue;
}

let snapshot: Promise<typeof import("./mainland-names.chunk.js")> | undefined;

export async function readMainlandNames(raw: string, { required = false } = {}): Promise<MainlandMatches | null> {
  const query = mainlandNameQuery(raw);
  if (!query) return null;
  snapshot ??= import("./mainland-names.chunk.js");
  try {
    return (await snapshot).findNames(query);
  } catch (error) {
    snapshot = undefined;
    // A failed load cannot rule out a collision when adding a listing.
    if (required) throw error;
    logFailure("tickers-search", "Could not load mainland company names")(error);
    return null;
  }
}

/** Separate from the A-share lookup, including its quick-add and offline paths. */
export async function readExchangeNames() {
  return (await import("./exchange-names.chunk.js")).directory;
}
