import { apiClient } from "../../../../api-client";
import { ApiRequestError } from "../../../../api-client/errors";
import type { TapeRange, TapeSnapshot } from "../../../../api-client/tape";
import { canonicalExchange, normalizeSymbol } from "../../../../utils/exchanges";
import { tapeTimeKey, tradeKey } from "./model";

const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const quantity = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const text = (value: unknown): value is string => typeof value === "string";
const timestamp = (value: unknown): value is string => typeof value === "string"
  && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value.slice(0, 10);
const day = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const nullableTime = (value: unknown) => value === null || timestamp(value);
const conditions = (value: unknown) => Array.isArray(value) && value.every(text);

/** Only client-authored failures have display translations. A provider gap may say the same words. */
export class TapeClientError extends Error {}

export function validateTape(data: TapeSnapshot, symbol: string, exchange: string): TapeSnapshot {
  if (!data || !text(data.source) || !data.source.trim() || data.symbol !== normalizeSymbol(symbol) || canonicalExchange(data.exchange) !== canonicalExchange(exchange)
    || !timestamp(data.generatedAt) || !nullableTime(data.asOf) || !nullableTime(data.observedFrom)
    || !["available", "partial", "unavailable"].includes(data.status)
    || !Array.isArray(data.gaps) || !data.gaps.every(text) || typeof data.connected !== "boolean"
    || data.access !== "realtime" && data.access !== "delayed"
    || data.feed !== (data.access === "realtime" ? "sip" : "delayed_sip") || data.delaySeconds !== (data.access === "realtime" ? 0 : 900)
    || !data.capacity || !count(data.capacity.trades) || data.capacity.trades > 1000 || !count(data.capacity.quotes) || data.capacity.quotes > 500
    || !Array.isArray(data.trades) || data.trades.length > data.capacity.trades || !Array.isArray(data.quotes) || data.quotes.length > data.capacity.quotes
    || !data.dropped || !count(data.dropped.trades) || !count(data.dropped.quotes) || !count(data.corrections) || !count(data.cancels)
    || data.window !== undefined && (!data.window || !timestamp(data.window.from) || !timestamp(data.window.to) || !data.window.truncated
      || typeof data.window.truncated.trades !== "boolean" || typeof data.window.truncated.quotes !== "boolean")) {
    throw new TapeClientError("The server returned an invalid tape snapshot");
  }
  const cutoffDate = new Date(Date.parse(data.generatedAt) - data.delaySeconds * 1000).toISOString();
  const cutoff = `${cutoffDate.slice(0, 19)}.${tapeTimeKey(data.generatedAt).slice(20, 29)}Z`;
  const seen = new Set<string>();
  for (const row of data.trades) {
    if (!row || !text(row.id) || !/^\d+$/.test(row.id) || !timestamp(row.timestamp) || tapeTimeKey(row.timestamp) > cutoff
      || !positive(row.price) || !positive(row.size) || !text(row.exchange) || !text(row.tape) || !conditions(row.conditions)
      || seen.has(tradeKey(row))) throw new TapeClientError("The server returned invalid tape trades");
    seen.add(tradeKey(row));
  }
  for (const row of data.quotes) {
    if (!row || !timestamp(row.timestamp) || tapeTimeKey(row.timestamp) > cutoff || row.bid !== null && !positive(row.bid)
      || row.ask !== null && !positive(row.ask) || !quantity(row.bidSize) || !quantity(row.askSize)
      || !text(row.bidExchange) || !text(row.askExchange) || !text(row.tape) || !conditions(row.conditions)) {
      throw new TapeClientError("The server returned invalid NBBO history");
    }
  }
  if (!data.session || !nullableTime(data.session.asOf)
    || data.session.date !== null && !day(data.session.date)
    || data.session.asOf !== null && tapeTimeKey(data.session.asOf) > cutoff
    || (data.session.high === null) !== (data.session.asOf === null)
    || (data.session.low === null) !== (data.session.asOf === null)
    || (data.session.date === null) !== (data.session.asOf === null) || data.session.high !== null && !positive(data.session.high)
    || data.session.low !== null && !positive(data.session.low)
    || data.session.high != null && data.session.low != null && data.session.low > data.session.high) throw new TapeClientError("The server returned invalid session context");
  // Public attribution is stable across backend versions; event prices, identities and nanoseconds survive.
  return { ...data, source: "Gloom Cloud", trades: [...data.trades].sort((a, b) => tapeTimeKey(a.timestamp).localeCompare(tapeTimeKey(b.timestamp))),
    quotes: [...data.quotes].sort((a, b) => tapeTimeKey(a.timestamp).localeCompare(tapeTimeKey(b.timestamp))) };
}
/** The latest tape, or with a `range` that window of the session. */
export async function fetchTape(symbol: string, exchange: string, signal?: AbortSignal,
  client: Pick<typeof apiClient, "getCloudTape"> = apiClient, range?: TapeRange): Promise<TapeSnapshot> {
  // The tape names US venues by their codes: a listing found as NYSEARCA is asked as ARCA, as it is answered.
  const venue = canonicalExchange(exchange);
  try { return validateTape(await (range ? client.getCloudTape(symbol, venue, signal, range) : client.getCloudTape(symbol, venue, signal)), symbol, exchange); }
  catch (error) {
    if (error instanceof ApiRequestError && [404, 503].includes(error.status ?? 0)) throw new TapeClientError("Time and sales is not available yet.");
    // A rejected request answers with an unavailable snapshot; show its reason, not the JSON body.
    if (error instanceof ApiRequestError) {
      const reason = tapeGap(error.details);
      if (reason) throw new Error(reason);
    }
    throw error;
  }
}

/** The first stated gap of an unavailable tape snapshot, as the request's parsed error body holds it. */
function tapeGap(details: Readonly<Record<string, unknown>> | undefined): string | null {
  const gaps = details?.gaps;
  return Array.isArray(gaps) && typeof gaps[0] === "string" ? gaps[0] : null;
}

