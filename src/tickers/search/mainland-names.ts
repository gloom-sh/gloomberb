import { foldTypedText } from "../../utils/typed-text";
import { canonicalExchange, parsePublicTickerKey } from "../../utils/exchanges";
import { logFailure } from "../../utils/log-failure";
import type { TickerMetadata } from "../../types/ticker";
import { exchangeNameDirectory, mainlandNameDirectory } from "./name-directories";

export interface MainlandListing {
  name: string;
  key: string;
  code: string;
  exchange: "SSE" | "SZSE";
}

export interface HongKongListing extends Omit<MainlandListing, "exchange"> {
  exchange: "HKEX";
  currency: "HKD" | "CNY";
}

export type MainlandMatches = NameMatches<MainlandListing>;
export interface EquityMatches extends NameMatches<MainlandListing | HongKongListing> {
  /** Search and read-only requests only. Never an exact name for collection writes. */
  compactCounter?: boolean;
  otherCounters?: Set<string>;
}

export interface NameMatches<T> {
  listings: T[];
  exact: boolean;
}

export interface MainlandQuery {
  text: string;
  chinese: boolean;
  exchange?: MainlandListing["exchange"];
}

/** Search-only. Never pass these spellings to a ticker resolver as symbol aliases. */
function mainlandNameQuery(raw: string): MainlandQuery | null {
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

function mainlandListingKey(symbol: string, exchange?: string): string {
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
  snapshot ??= mainlandNameDirectory();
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
  return (await exchangeNameDirectory()).directory;
}

/** Combine both complete sets before any surface limits rows. */
export async function readEquityNames(raw: string, required = false): Promise<EquityMatches | null> {
  const input = foldTypedText(raw).trim().toLowerCase().replaceAll("ü", "v");
  const match = /^([\p{Script=Han}a-z0-9()& ]+(?:-[a-z]+)?)(?::([a-z]+)|\.(hk|ss|sh|sz))?$/u.exec(input);
  if (!match) return readMainlandNames(raw, { required });
  const text = match[1]!.trim();
  const chinese = /\p{Script=Han}/u.test(text);
  const suffixes: Record<string, string> = { hk: "HKEX", ss: "SSE", sh: "SSE", sz: "SZSE" };
  const venue = match[2] ? canonicalExchange(match[2].toUpperCase()) : suffixes[match[3] ?? ""];
  if (venue && !["HKEX", "SSE", "SZSE"].includes(venue)) return null;
  if (!chinese && (!/^[a-z]+$/.test(text) || text.length < (venue ? 2 : 3))) return readMainlandNames(raw, { required });
  if (text.length < 2) return null;
  if (venue && venue !== "HKEX" && !chinese) return readMainlandNames(text + ":" + venue, { required });

  // A mainland company's published spelling may itself contain characters such as 昇 or 乾.
  const original = venue === "HKEX" ? null : readMainlandNames(venue ? text + ":" + venue : text, { required });
  const exchangeNames = exchangeNameDirectory().catch((error) => {
    if (required) throw error;
    logFailure("tickers-search", "Could not load Hong Kong company names")(error);
    return null;
  });
  const [hk, literal] = await Promise.all([exchangeNames, original]);
  const folded = hk && chinese ? hk.foldName(text) : text;
  const local = hk && (!venue || venue === "HKEX") ? hk.findHongKongNames(folded, chinese) : null;
  if (venue === "HKEX") return local;
  let mainland = literal;
  if (!mainland?.exact && folded !== text) {
    const simplified = await readMainlandNames(venue ? folded + ":" + venue : folded, { required });
    if (simplified?.exact || !mainland) mainland = simplified;
  }
  if (!local) return mainland;
  if (!mainland || (local.otherCounters && !mainland.exact)) return local;
  if (mainland.exact !== local.exact) return mainland.exact ? mainland : local;
  return { exact: local.exact, listings: [...mainland.listings, ...local.listings] };
}

export function equityListingKey(symbol: string, exchange?: string): string {
  const parsed = parsePublicTickerKey(symbol);
  const venue = parsed.exchange || canonicalExchange(exchange);
  const hk = /^(\d{1,5})(\.HK)?$/.exec(parsed.symbol);
  if (hk && (venue === "HKEX" || (!venue && hk[2]))) return String(Number(hk[1])).padStart(4, "0") + ":HKEX";
  return mainlandListingKey(symbol, exchange);
}

/** Another currency than an RMB counter's. A missing one says nothing, and brokers file these lines under CNH. */
export function conflictsWithCounter(currency: string | undefined): boolean {
  return !!currency && currency !== "CNY" && currency !== "CNH";
}

/** Whether a row saved for an RMB counter records another currency, itself or in a broker's contract. */
export function savedRowConflictsWithCounter({ currency, broker_contracts }: Pick<TickerMetadata, "currency" | "broker_contracts">): boolean {
  return [currency, ...(broker_contracts ?? []).map((contract) => contract.currency)].some(conflictsWithCounter);
}

export function isCounterName(raw: string): boolean {
  // A guard while the directory is unavailable, never proof of a counter identity.
  return /\p{Script=Han}(?:.*-[a-z]*|_?(?:sw|w)?)r(?::[a-z]+|\.(?:hk|ss|sh|sz))*$/iu.test(foldTypedText(raw).replace(/\s+/g, ""));
}
