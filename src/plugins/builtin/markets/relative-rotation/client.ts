import { canonicalExchange, normalizeSymbol } from "../../../../utils/exchanges";
import { apiClient } from "../../../../api-client";
import type {
  CloudMarketResponse,
  CloudPricePointPayload,
  CloudQuotePayload,
} from "../../../../api-client/types";
import { createPluginCache } from "../../../../data/plugin-cache";
import { isAccessDenied } from "../../../../api-client/errors";
import { isContinuousFuture, rollAdjustedHistory } from "../../../../market-data/futures-roll-returns";
import { quoteTradingExchange } from "../../../../market-data/quotes/metadata";
import { cachedCloudResource, loadCloudResource } from "../../shared/cloud-resource";
import {
  buildRotation,
  rotationId,
  type RotationHistory,
  type RotationInstrument,
  type RotationPayload,
} from "./model";

export const rotationCache = createPluginCache<RotationPayload>({
  kind: "relative-rotation",
  source: "gloom-cloud",
  // 4: a crypto benchmark's weeks end on Sunday; copies from before read none of them.
  schemaVersion: 4,
  policy: { staleMs: 30 * 60_000, expireMs: 7 * 86_400_000 },
});
type RotationClient = Pick<
  typeof apiClient,
  "getCloudHistory" | "getCloudQuotesBatch"
>;
export function validateRotationHistory(
  response: CloudMarketResponse<CloudPricePointPayload[]>,
  instrument?: RotationInstrument,
  currency?: string | null,
): CloudPricePointPayload[] {
  if (
    response.status !== "success" ||
    !Array.isArray(response.data) ||
    !response.data.length
  )
    throw new Error(response.reasonCode ?? "Daily history unavailable.");
  if (
    response.providerMeta?.servedResolution &&
    !["1d", "1day"].includes(response.providerMeta.servedResolution)
  )
    throw new Error("Cloud did not return daily bars.");
  const metadata = response.providerMeta;
  if (
    instrument &&
    ((metadata?.normalizedSymbol &&
      normalizeSymbol(metadata.normalizedSymbol) !==
        normalizeSymbol(instrument.symbol)) ||
      (metadata?.normalizedExchange &&
        instrument.exchange &&
        canonicalExchange(metadata.normalizedExchange) !==
          canonicalExchange(instrument.exchange)))
  )
    throw new Error(
      "History listing identity does not match the requested instrument.",
    );
  const units = [response.currency, metadata?.currency].filter(
    (value): value is string => !!value,
  );
  if (currency && units.some((value) => value !== currency))
    throw new Error("History currency does not match the listing currency.");
  if (
    response.data.length > 1500 ||
    response.data.some(
      (row) =>
        !row ||
        typeof row.date !== "string" ||
        !Number.isFinite(Date.parse(row.date)) ||
        !Number.isFinite(row.close) ||
        row.close <= 0,
    )
  )
    throw new Error("Invalid daily history.");
  return response.data;
}
/** The venue a quote is for, as `quote` names it; empty when it names none. */
function listingVenue(quote: CloudQuotePayload | undefined): string {
  return quote ? quoteTradingExchange(quote) : "";
}
export async function fetchRotation(
  benchmark: RotationInstrument,
  instruments: RotationInstrument[],
  trail = 6,
  client: RotationClient = apiClient,
  now = new Date(),
): Promise<RotationPayload> {
  const unique = [
    ...new Map(
      [benchmark, ...instruments].map((row) => [rotationId(row), row]),
    ).values(),
  ];
  const quotes = new Map<string, CloudQuotePayload>();
  let quoteError: string | null = null;
  try {
    const result = await client.getCloudQuotesBatch(unique, "cache-first");
    for (const item of result.data?.items ?? []) {
      const instrument = unique.find(
        (row) =>
          row.symbol === item.symbol &&
          (canonicalExchange(row.exchange) ===
            canonicalExchange(item.exchange) ||
            !row.exchange),
      );
      if (instrument && item.status === "success" && item.data)
        quotes.set(rotationId(instrument), item.data);
    }
  } catch (error) {
    if (isAccessDenied(error)) throw error;
    quoteError = "Listing currencies unavailable.";
  }
  // A benchmark typed without its exchange (ACWI) is the listing its quote is for (ACWI:NASDAQ), as `quote`
  // reads it: that venue's calendar picks the weekly closes.
  const venue = benchmark.exchange
    ? ""
    : listingVenue(quotes.get(rotationId(benchmark)));
  const reference = venue ? { ...benchmark, exchange: venue } : benchmark;
  const requested = unique.map((row) => ({
    id: rotationId(row),
    instrument: rotationId(row) === rotationId(benchmark) ? reference : row,
  }));
  const start = new Date(now);
  start.setUTCFullYear(start.getUTCFullYear() - 3);
  start.setUTCDate(1);
  const end = now.toISOString().slice(0, 10),
    startDate = start.toISOString().slice(0, 10);
  const results = new Map<string, RotationHistory>();
  let next = 0;
  // Bound Cloud history requests; shared server caches batch upstream demand.
  await Promise.all(
    Array.from({ length: Math.min(4, requested.length) }, async () => {
      while (next < requested.length) {
        const { id, instrument } = requested[next++]!,
          currency = quotes.get(id)?.currency ?? null;
        try {
          const response = await client.getCloudHistory(
            instrument.symbol,
            instrument.exchange,
            {
              interval: "1day",
              outputsize: 1000,
              startDate,
              endDate: end,
              rangeKey: "3Y",
            },
          );
          const validated = validateRotationHistory(response, instrument, currency);
          const points = isContinuousFuture(instrument.symbol)
            ? rollAdjustedHistory(
              validated.map((row) => ({ ...row, date: new Date(row.date) })),
              instrument.symbol,
            ).points.map((point) => ({
              ...point,
              date: point.date instanceof Date ? point.date.toISOString() : String(point.date),
            }))
            : validated;
          results.set(id, {
            instrument,
            currency,
            points,
            asOf: response.asOf ?? null,
            stale: response.stale === true,
            error: quoteError,
          });
        } catch (error) {
          if (isAccessDenied(error)) throw error;
          results.set(id, {
            instrument,
            currency,
            points: [],
            asOf: null,
            stale: false,
            error:
              error instanceof Error ? error.message : "History unavailable.",
          });
        }
      }
    }),
  );
  return buildRotation(
    results.get(rotationId(benchmark))!,
    instruments.map((row) => results.get(rotationId(row))!),
    trail,
    now,
  );
}
const key = (
  benchmark: RotationInstrument,
  instruments: RotationInstrument[],
  trail: number,
) =>
  `${rotationId(benchmark)}|${instruments.map(rotationId).join(",")}|${trail}`;
export function cachedRotation(
  benchmark: RotationInstrument,
  instruments: RotationInstrument[],
  trail: number,
) {
  return cachedCloudResource(rotationCache, key(benchmark, instruments, trail));
}
export function loadRotation(
  benchmark: RotationInstrument,
  instruments: RotationInstrument[],
  trail: number,
  force = false,
) {
  return loadCloudResource(
    rotationCache,
    key(benchmark, instruments, trail),
    () => fetchRotation(benchmark, instruments, trail),
    { force },
  );
}
