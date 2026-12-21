import { tickerHasListingSuffix } from "../sources/listing-symbols";
import { hydrateTickerMetadata } from "../tickers/metadata";
import type { TickerMetadata, TickerRecord } from "../types/ticker";
import { normalizeSymbol, parsePublicTickerKey, usShareClassSpellings } from "../utils/exchanges";
import { isRecord } from "../utils/guards";
import type { TickerSaveExpectation } from "./ticker-writes";

/** Include the saved source of a staged research alias as well as its destination. */
export function verificationKeys(symbol: string, expected?: TickerSaveExpectation): string[] {
  const choice = expected && typeof expected === "object" && "choice" in expected ? expected.choice : undefined;
  if (!choice) return [symbol];
  return choice.savedSymbol ? [symbol, choice.key, choice.savedSymbol] : [symbol, choice.key];
}

// Only used to rule out ownership by an unreadable row. Neither the venue
// nor the currency inside that row can be relied on to distinguish listings.
function possibleSymbols(key: string): string[] {
  const { symbol } = parsePublicTickerKey(key);
  if (!symbol || symbol.includes(":") || !/[\p{L}\p{N}]/u.test(symbol)) return [];
  const variants = usShareClassSpellings(symbol) ?? [symbol];
  if (tickerHasListingSuffix(symbol) || /^\d{6}\.SH$/.test(symbol)) variants.push(symbol.slice(0, symbol.lastIndexOf(".")));
  return variants.map(value => value.replace(/^0+(?=\d+$)/, ""));
}

function unrelated(key: string, keys: readonly string[] | undefined): boolean {
  if (!keys?.length) return false;
  const candidates = possibleSymbols(key);
  return candidates.length > 0 && keys.every(target => {
    const symbols = possibleSymbols(target);
    return symbols.length > 0 && !symbols.some(symbol => candidates.includes(symbol));
  });
}

/**
 * Use the same evidence at verification and under the write lock. Keep the
 * physical key even when JSON decoding fails. Only the target's original
 * metadata is used for an edit, never a reconstructed copy of the store.
 */
export function verificationRows<T>(
  entries: Iterable<readonly [string, T]>,
  keys: readonly string[] | undefined,
  decode: (value: T) => unknown = value => value,
) {
  const rows = new Map<string, TickerRecord>();
  const raw = new Map<string, TickerMetadata>();
  for (const [key, value] of entries) {
    let data: unknown;
    try {
      data = decode(value);
      if (!isRecord(data) || typeof data.ticker !== "string" || normalizeSymbol(data.ticker) !== normalizeSymbol(key)) {
        throw new Error("Invalid stored ticker key.");
      }
      const metadata = hydrateTickerMetadata(data);
      if (typeof metadata.exchange !== "string" || (metadata.assetCategory != null && typeof metadata.assetCategory !== "string")
        || metadata.broker_contracts?.some(contract => !isRecord(contract))) {
        throw new Error("Invalid stored ticker identity.");
      }
      rows.set(key, { metadata });
      raw.set(key, data as unknown as TickerMetadata);
    } catch (error) {
      if (!unrelated(key, keys) || (isRecord(data) && typeof data.ticker === "string" && !unrelated(data.ticker, keys))) {
        throw new Error("Cannot verify stored ticker.", { cause: error });
      }
    }
  }
  return { rows, raw };
}
