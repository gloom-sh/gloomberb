import { sourceDidNotAnswer } from "../../../../api-client/errors";
import { apiClient } from "../../../../api-client";
import type {
  GpuBoardPayload, GpuEvent, GpuEventsPayload, GpuHistoryPayload, GpuHistoryQuery, GpuIndexLatest, GpuIndexPayload, GpuIndexPoint, GpuIndexQuery, GpuObservation, GpuSettle,
} from "../../../../api-client/gpu";
import { createPluginCache } from "../../../../data/plugin-cache";
import { markSavedCopy, oldestSavedCopyAt } from "../../../../data/saved-copies";
import type { DataProvider } from "../../../../types/data-provider";
import { hasUniqueIds, isFiniteNumber, isIsoInstant, isNonNegativeInt, isNullableFinite, isNullableIsoInstant, isNullableString, isOptionalString, isPositiveNumber, isRecord, isStringArray, pickKeys } from "../../../../utils/guards";
import { cachedCloudResource, cloudDisplayCacheKey, loadCloudResource, unavailableOnServer, type CloudResource } from "../../shared/cloud-resource";
import { equityFiveDayReturn, GPU_EQUITIES, gpuPreviewRows, type GpuPreviewRow } from "./model";

export const GPU_NOT_AVAILABLE = "GPU rental prices are not available yet.";
const GPU_INDEX_NOT_AVAILABLE = "The GPU index is not available yet.";
const cacheOptions = { source: "gloom-cloud", schemaVersion: 5, policy: { staleMs: 5 * 60_000, expireMs: 7 * 86_400_000 } };
export const gpuBoardCache = createPluginCache<GpuBoardPayload>({ ...cacheOptions, kind: "gpu-board", encode: boardForDisplay });
export const gpuHistoryCache = createPluginCache<GpuHistoryPayload>({ ...cacheOptions, kind: "gpu-history", encode: historyForDisplay });
export const gpuEventsCache = createPluginCache<GpuEventsPayload>({ ...cacheOptions, kind: "gpu-events", encode: eventsForDisplay });
export const gpuIndexCache = createPluginCache<GpuIndexPayload>({ ...cacheOptions, kind: "gpu-index", encode: indexForDisplay });

function publicEvidenceUrl(value: string | null | undefined) {
  if (value == null) return value;
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password && !url.search && !url.hash ? value : null;
}

function evidenceForDisplay(value: Pick<GpuObservation, "provenance" | "provenanceLabel" | "sourceUrl" | "evidenceUrl">) {
  return { ...pickKeys(value, ["provenance", "provenanceLabel"]), sourceUrl: publicEvidenceUrl(value.sourceUrl), evidenceUrl: publicEvidenceUrl(value.evidenceUrl) };
}

function observationForDisplay(value: GpuObservation): GpuObservation {
  return {
    ...pickKeys(value, ["source", "skuKey", "provider", "providerClass", "region", "gpuModel", "gpuCount", "formFactor", "memoryGb",
      "basis", "term", "pricePerGpuHr", "priceNodeHr", "currency", "availability", "observedAt", "effectiveAt"]),
    ...evidenceForDisplay(value),
    ...(value.stats && { stats: pickKeys(value.stats, ["n", "min", "max", "p25", "p75", "constituents", "rawMedian", "chainFactor", "constituentPrices"]) }),
  };
}

function displayAccess(access: GpuBoardPayload["access"]) {
  return access && pickKeys(access, ["tier", "preview", "locked"]);
}

function boardForDisplay(value: GpuBoardPayload): GpuBoardPayload {
  return { ...pickKeys(value, ["generatedAt", "status", "asOf", "stale", "gaps"]), access: displayAccess(value.access),
    rows: value.rows.map((row) => ({ ...observationForDisplay(row), ...pickKeys(row,
      ["id", "label", "sourceLabel", "change1d", "change7d", "change30d", "stale", "lastError"]) })),
    settles: value.settles?.map((settle) => pickKeys(settle, ["id", "date", "settleAt", "gpuModel", "formFactor", "memoryGb", "label", "status",
      "pricePerGpuHr", "currency", "kind", "corrects", "publishedAt", "change1d", "change7d", "change30d"])),
  };
}

function historyForDisplay(value: GpuHistoryPayload): GpuHistoryPayload {
  return { generatedAt: value.generatedAt, access: displayAccess(value.access), points: value.points.map(observationForDisplay),
    effectivePoints: value.effectivePoints.map(observationForDisplay) };
}

function eventsForDisplay(value: GpuEventsPayload): GpuEventsPayload {
  return { generatedAt: value.generatedAt, access: displayAccess(value.access), events: value.events.map((event) => ({
    ...pickKeys(event, ["id", "origin", "kind", "oldAvailability", "newAvailability", "source", "skuKey", "provider", "gpuModel", "formFactor", "memoryGb",
      "basis", "observedAt", "effectiveAt", "oldPrice", "newPrice", "changePct", "oldMembers", "newMembers"]), ...evidenceForDisplay(event),
  })) };
}

const INDEX_POINT_KEYS = ["seriesId", "date", "pricePerGpuHr", "indexPricePerGpuHr", "level", "providers", "reconstructed", "calculatedAt"] as const;
function indexForDisplay(value: GpuIndexPayload): GpuIndexPayload {
  return { generatedAt: value.generatedAt, access: displayAccess(value.access),
    latest: value.latest.map((row) => pickKeys(row, [...INDEX_POINT_KEYS, "kind", "gpuModel", "formFactor", "memoryGb", "market", "label", "historyStart",
      "low", "high", "change1d", "change7d", "change30d", "change90d", "change1y", "trail"])),
    points: value.points.map((point) => pickKeys(point, INDEX_POINT_KEYS)) };
}

const record = isRecord as (value: unknown) => value is Record<string, any>;
const basis = (value: unknown) => ["list", "spot", "ask", "reserved", "index", "reference"].includes(String(value));
const provenance = (value: unknown) => value === undefined || ["archive", "official-history", "live", "reference"].includes(String(value));
const validAccess = (value: unknown) => value === undefined || record(value) && ["pro", "preview"].includes(value.tier)
  && typeof value.preview === "boolean" && typeof value.locked === "boolean";
const validEvidence = (row: Record<string, any>) => provenance(row.provenance) && isOptionalString(row.provenanceLabel)
  && [row.evidenceUrl, row.sourceUrl].every((value) => value === undefined || value === null || typeof value === "string" && /^https?:\/\//.test(value));

/** Account and plan transitions must never reuse a full-history cache as a free preview. */
const readGpuResource = <T,>(cache: ReturnType<typeof createPluginCache<T>>, key: string, validate: (data: T) => T) =>
  cachedCloudResource(cache, cloudDisplayCacheKey(key), validate);
const loadGpuResource = <T,>(cache: ReturnType<typeof createPluginCache<T>>, key: string, fetch: () => Promise<T>, force: boolean, validate: (data: T) => T): Promise<CloudResource<T>> =>
  loadCloudResource(cache, cloudDisplayCacheKey(key), fetch, { force, validate });

function validObservation(row: unknown): row is GpuObservation {
  if (!record(row)) return false;
  const stats = row.stats;
  const reference = row.basis === "reference" || row.provenance === "reference";
  if (reference && (row.basis !== "reference" || row.provenance !== "reference" || !/^ref-[ab]$/.test(row.source)
    || !/^[a-z0-9-]+$/.test(row.skuKey) || !/^Reference index [AB], [A-Z0-9][A-Za-z0-9 -]{0,50}$/.test(row.provider)
    || row.sourceUrl != null || row.evidenceUrl != null)) return false;
  return validEvidence(row) && [row.source, row.skuKey, row.provider, row.region, row.gpuModel].every((value) => typeof value === "string" && value.length > 0)
    && ["hyperscaler", "neocloud", "marketplace", "aggregate"].includes(row.providerClass)
    && Number.isInteger(row.gpuCount) && row.gpuCount > 0 && isNullableString(row.formFactor)
    && (row.memoryGb === null || isPositiveNumber(row.memoryGb))
    && basis(row.basis) && isOptionalString(row.term) && isPositiveNumber(row.pricePerGpuHr)
    && (row.priceNodeHr === null || isPositiveNumber(row.priceNodeHr))
    && row.currency === "USD" && isNullableString(row.availability) && isIsoInstant(row.observedAt) && isNullableIsoInstant(row.effectiveAt)
    && (stats === undefined || record(stats) && isNonNegativeInt(stats.n)
      && isPositiveNumber(stats.min) && isFiniteNumber(stats.max) && stats.min <= stats.max
      && [stats.p25, stats.p75, stats.rawMedian, stats.chainFactor].every((value) => value === undefined || isPositiveNumber(value))
      && (stats.p25 === undefined || stats.p75 === undefined || stats.p25 <= stats.p75)
      && (stats.constituents === undefined || isStringArray(stats.constituents))
      && (stats.constituentPrices === undefined || record(stats.constituentPrices) && Object.values(stats.constituentPrices).every(isPositiveNumber)));
}

function validSettle(row: unknown): row is GpuSettle {
  if (!record(row)) return false;
  const settled = row.status === "settled";
  return [row.id, row.gpuModel, row.formFactor, row.label].every((value) => typeof value === "string" && value.length > 0)
    && typeof row.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(row.date) && isIsoInstant(row.settleAt) && isIsoInstant(row.publishedAt)
    && (row.memoryGb === null || isPositiveNumber(row.memoryGb))
    && (settled ? isPositiveNumber(row.pricePerGpuHr) : row.status === "no-settle" && row.pricePerGpuHr === null)
    && row.currency === "USD" && ["settle", "correction"].includes(row.kind) && isNullableString(row.corrects)
    && [row.change1d, row.change7d, row.change30d].every(isNullableFinite);
}

function validateBoard(payload: GpuBoardPayload): GpuBoardPayload {
  if (!record(payload) || !validAccess(payload.access) || !isIsoInstant(payload.generatedAt) || !isNullableIsoInstant(payload.asOf) || typeof payload.stale !== "boolean"
    || !["available", "partial", "unavailable"].includes(payload.status) || !isStringArray(payload.gaps)
    || !Array.isArray(payload.rows) || !payload.rows.every((row) => validObservation(row)
      && typeof row.id === "string" && row.id === `${row.source}:${row.skuKey}` && typeof row.label === "string" && typeof row.sourceLabel === "string"
      && [row.change1d, row.change7d, row.change30d].every(isNullableFinite) && typeof row.stale === "boolean" && isNullableString(row.lastError))
    || !hasUniqueIds(payload.rows)) throw new Error("The server returned invalid GPU rental prices.");
  // The settles ride along with the board: one that does not read right is left out, never the board with it.
  return payload.settles === undefined ? payload
    : { ...payload, settles: Array.isArray(payload.settles) ? payload.settles.filter(validSettle) : [] };
}

function validateHistory(payload: GpuHistoryPayload): GpuHistoryPayload {
  if (!record(payload) || !validAccess(payload.access) || !isIsoInstant(payload.generatedAt) || !Array.isArray(payload.points) || !payload.points.every(validObservation)
    || !Array.isArray(payload.effectivePoints) || !payload.effectivePoints.every(validObservation)) throw new Error("The server returned invalid GPU price history.");
  return payload;
}

function validateEvents(payload: GpuEventsPayload): GpuEventsPayload {
  if (!record(payload) || !validAccess(payload.access) || !isIsoInstant(payload.generatedAt) || !Array.isArray(payload.events) || !payload.events.every((event) => record(event)
    && [event.id, event.source, event.skuKey, event.provider, event.gpuModel].every((value) => typeof value === "string")
    && ["price", "membership", "availability"].includes(event.kind) && validEvidence(event)
    && isOptionalString(event.oldAvailability) && isOptionalString(event.newAvailability) && (event.origin === undefined || ["published", "observed"].includes(event.origin))
    && basis(event.basis) && isNullableString(event.formFactor) && isNullableFinite(event.memoryGb)
    && isIsoInstant(event.observedAt) && isNullableIsoInstant(event.effectiveAt) && isPositiveNumber(event.oldPrice)
    && isPositiveNumber(event.newPrice) && isFiniteNumber(event.changePct)
    && (event.oldMembers === null || isStringArray(event.oldMembers)) && (event.newMembers === null || isStringArray(event.newMembers))))
    throw new Error("The server returned invalid GPU price changes.");
  return payload;
}

const indexDay = (value: unknown) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
const validIndexPoint = (row: unknown): row is GpuIndexPoint => record(row) && typeof row.seriesId === "string" && row.seriesId.length > 0
  && indexDay(row.date) && (row.pricePerGpuHr === null || isPositiveNumber(row.pricePerGpuHr)) && isPositiveNumber(row.level)
  && (row.indexPricePerGpuHr == null || isPositiveNumber(row.indexPricePerGpuHr))
  && isNonNegativeInt(row.providers) && typeof row.reconstructed === "boolean" && isIsoInstant(row.calculatedAt);

function validIndexLatest(value: unknown): value is GpuIndexLatest {
  if (!validIndexPoint(value)) return false;
  const row = value as Record<string, any>;
  return (row.kind === "gpu" ? typeof row.gpuModel === "string" && isPositiveNumber(row.pricePerGpuHr) : row.kind === "composite" && row.gpuModel === null)
    && isNullableString(row.formFactor) && (row.memoryGb === null || isPositiveNumber(row.memoryGb))
    && ["on-demand", "spot"].includes(row.market) && typeof row.label === "string" && indexDay(row.historyStart)
    && [row.low, row.high, row.change1d, row.change7d, row.change30d, row.change90d, row.change1y].every(isNullableFinite)
    && Array.isArray(row.trail) && row.trail.every(isPositiveNumber);
}

function validateIndex(payload: GpuIndexPayload): GpuIndexPayload {
  if (!record(payload) || !validAccess(payload.access) || !isIsoInstant(payload.generatedAt) || !Array.isArray(payload.latest) || !payload.latest.every(validIndexLatest)
    || !Array.isArray(payload.points) || !payload.points.every(validIndexPoint)) throw new Error("The server returned an invalid GPU index.");
  return payload;
}

type GpuApi = Pick<typeof apiClient, "getCloudGpuBoard" | "getCloudGpuHistory" | "getCloudGpuEvents" | "getCloudGpuIndex">;

export async function fetchGpuBoard(client: Pick<GpuApi, "getCloudGpuBoard"> = apiClient): Promise<GpuBoardPayload> {
  let payload: GpuBoardPayload;
  try { payload = await client.getCloudGpuBoard(); }
  catch (error) { throw unavailableOnServer(error, GPU_NOT_AVAILABLE, [404, 503]); }
  const board = validateBoard(payload);
  // The server's source did not answer this time: a saved copy answers, as it does a 5xx.
  if (board.status === "unavailable") throw sourceDidNotAnswer(GPU_NOT_AVAILABLE);
  if (!board.rows.length) throw new Error(GPU_NOT_AVAILABLE);
  return board;
}

export async function fetchGpuHistory(query: GpuHistoryQuery, client: Pick<GpuApi, "getCloudGpuHistory"> = apiClient) {
  const payload = validateHistory(await client.getCloudGpuHistory(query));
  if ([...payload.points, ...payload.effectivePoints].some((row) => query.seriesId && `${row.source}:${row.skuKey}` !== query.seriesId
    || query.gpuModel && row.gpuModel !== query.gpuModel || query.basis && row.basis !== query.basis))
    throw new Error("The server returned history for a different GPU series.");
  return payload;
}

export async function fetchGpuEvents(gpuModel?: string, client: Pick<GpuApi, "getCloudGpuEvents"> = apiClient, kind?: GpuEvent["kind"]) {
  const payload = validateEvents(await client.getCloudGpuEvents({ ...(gpuModel ? { gpuModel } : {}), ...(kind ? { kind } : {}) }));
  // A server that does not read the kind yet sends every one.
  return kind ? { ...payload, events: payload.events.filter((event) => event.kind === kind) } : payload;
}

export async function fetchGpuIndex(query: GpuIndexQuery = {}, client: Pick<GpuApi, "getCloudGpuIndex"> = apiClient): Promise<GpuIndexPayload> {
  let payload: GpuIndexPayload;
  try { payload = await client.getCloudGpuIndex(query); }
  catch (error) { throw unavailableOnServer(error, GPU_INDEX_NOT_AVAILABLE, [404, 503]); }
  const index = validateIndex(payload);
  if (query.seriesId && [...index.latest, ...index.points].some((row) => row.seriesId !== query.seriesId))
    throw new Error("The server returned a different GPU index series.");
  return index;
}

/** Every day of the longest series, with room for years more. */
const INDEX_HISTORY_LIMIT = 20_000;
export const getCachedGpuIndex = () => readGpuResource(gpuIndexCache, "latest", validateIndex);
export const loadGpuIndex = (force = false) => loadGpuResource(gpuIndexCache, "latest", () => fetchGpuIndex(), force, validateIndex);
const getCachedGpuIndexSeries = (seriesId: string) => readGpuResource(gpuIndexCache, `series:${seriesId}`, validateIndex);
export const loadGpuIndexSeries = (seriesId: string, force = false) => loadGpuResource(gpuIndexCache, `series:${seriesId}`,
  () => fetchGpuIndex({ seriesId, limit: INDEX_HISTORY_LIMIT }), force, validateIndex);
export async function loadGpuIndexHistory(ids: readonly string[], force = false) {
  const histories = await Promise.all(ids.map((id) => loadGpuIndexSeries(id, force)));
  return combineGpuResources(histories, { histories });
}
export function getCachedGpuIndexHistory(ids: readonly string[]) {
  const histories = ids.map(getCachedGpuIndexSeries);
  return histories.every((history) => history !== null) ? combineGpuResources(histories, { histories }) : null;
}
export const getCachedGpuBoard = () => readGpuResource(gpuBoardCache, "board", validateBoard);
/**
 * A series is read a day at a time (its last reading of the day) for a line beside another and for a trend. The series
 * opened in History, and the hourly availability study, read every observation.
 */
export interface GpuHistoryRead { id: string; daily: boolean }
const historyKey = ({ id, daily }: GpuHistoryRead) => `series:${id}${daily ? ":day" : ""}`;
const getCachedGpuHistory = (read: GpuHistoryRead) => readGpuResource(gpuHistoryCache, historyKey(read), validateHistory);
export const getCachedGpuReferences = () => readGpuResource(gpuHistoryCache, "reference-catalog", validateHistory);
const eventsKey = (gpuModel?: string, kind?: GpuEvent["kind"]) => `${gpuModel ?? "all"}${kind ? `:${kind}` : ""}`;
export const getCachedGpuEvents = (gpuModel?: string, kind?: GpuEvent["kind"]) => readGpuResource(gpuEventsCache, eventsKey(gpuModel, kind), validateEvents);
export const loadGpuBoard = (force = false) => loadGpuResource(gpuBoardCache, "board", () => fetchGpuBoard(), force, validateBoard);
export const loadGpuHistory = (read: GpuHistoryRead, force = false) => loadGpuResource(gpuHistoryCache, historyKey(read),
  () => fetchGpuHistory({ seriesId: read.id, limit: 10_000, ...(read.daily ? { interval: "day" as const } : {}) }), force, validateHistory);
export const loadGpuReferences = (force = false) => loadGpuResource(gpuHistoryCache, "reference-catalog",
  () => fetchGpuHistory({ basis: "reference", interval: "day", limit: 10_000 }), force, validateHistory);
/**
 * The free board is three rows of one GPU. The rows it leaves out for the
 * GPUs a reader asks about come from each GPU's own free preview, the latest
 * rows the history serves without an account. A Pro board needs none.
 */
export function gpuPreviewModels(board: Pick<GpuBoardPayload, "access" | "rows">, models: readonly string[]): string[] {
  if (!board.access?.locked) return [];
  return [...new Set(models)].filter((model) => model && !board.rows.some((row) => row.gpuModel === model));
}
export async function fetchGpuModelPreviews(models: readonly string[], client: Pick<GpuApi, "getCloudGpuHistory"> = apiClient): Promise<GpuPreviewRow[]> {
  const previews = await Promise.all(models.map((gpuModel) => fetchGpuHistory({ gpuModel, limit: 10 }, client)));
  return previews.flatMap((payload) => gpuPreviewRows(payload.points));
}
function combineGpuResources<T, R extends object>(resources: CloudResource<T>[], data: R): R {
  const savedAt = oldestSavedCopyAt(resources);
  return savedAt === null ? data : markSavedCopy(data, savedAt);
}

function previewRows(previews: CloudResource<GpuHistoryPayload>[]) {
  return combineGpuResources(previews, { rows: previews.flatMap((preview) => gpuPreviewRows(preview.payload.points)) });
}

export function getCachedGpuModelPreviews(models: readonly string[]) {
  const previews = models.map((gpuModel) => readGpuResource(gpuHistoryCache, `preview:${gpuModel}`, validateHistory));
  return previews.every((preview) => preview !== null) ? previewRows(previews) : null;
}

export const loadGpuModelPreviews = async (models: readonly string[], force = false) => {
  const previews = await Promise.all(models.map((gpuModel) => loadGpuResource(gpuHistoryCache, `preview:${gpuModel}`,
    () => fetchGpuHistory({ gpuModel, limit: 10 }), force, validateHistory)));
  return previewRows(previews);
};
export async function loadGpuHistoryGroup(reads: readonly GpuHistoryRead[], force: boolean) {
  const histories = await Promise.all(reads.map((read) => loadGpuHistory(read, force)));
  return combineGpuResources(histories, { histories });
}

export function getCachedGpuHistoryGroup(reads: readonly GpuHistoryRead[]) {
  const histories = reads.map(getCachedGpuHistory);
  return histories.every((history) => history !== null) ? combineGpuResources(histories, { histories }) : null;
}
export const loadGpuEvents = (gpuModel?: string, force = false, kind?: GpuEvent["kind"]) => loadGpuResource(gpuEventsCache, eventsKey(gpuModel, kind),
  () => fetchGpuEvents(gpuModel, undefined, kind), force, validateEvents);

/** Six daily closes, independently dated from the current quote, and the month they come from. Missing data stays unavailable. */
export async function loadGpuEquityHistory(provider: Pick<DataProvider, "getPriceHistory">) {
  return Promise.all(GPU_EQUITIES.map(async ({ symbol }) => {
    try {
      const history = await provider.getPriceHistory(symbol, "", "1M");
      return { symbol, ...equityFiveDayReturn(history), history, error: null };
    } catch { return { symbol, value: null, asOf: null, history: [], error: `${symbol}: daily closes unavailable` }; }
  }));
}
