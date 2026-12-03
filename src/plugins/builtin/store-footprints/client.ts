import { apiClient } from "../../../api-client";
import type { CloudAltStoresParams, CloudAltStoresPayload } from "../../../api-client/altdata";
import { unavailableText } from "../../../components/ui/status";
import { createPluginCache, savedCopyForTransientFailure } from "../../../data/plugin-cache";
import { unavailableOnServer } from "../shared/cloud-resource";

export const storeFootprintsCache = createPluginCache<CloudAltStoresPayload>({
  kind: "store-footprints",
  source: "gloom-cloud",
  schemaVersion: 1,
  policy: { staleMs: 15 * 60_000, expireMs: 7 * 24 * 60 * 60_000 },
});

function cacheKey(params: CloudAltStoresParams): string {
  return [
    params.symbol?.trim().toUpperCase() ?? "",
    params.q?.trim().toLowerCase() ?? "",
    params.country?.trim().toUpperCase() ?? "",
    params.city?.trim().toLowerCase() ?? "",
    String(params.limit ?? 80),
  ].join("|");
}

export async function fetchAltStores(
  params: CloudAltStoresParams = {},
  client: Pick<typeof apiClient, "getCloudAltStores"> = apiClient,
): Promise<CloudAltStoresPayload> {
  try {
    return await client.getCloudAltStores(params);
  } catch (error) {
    throw unavailableOnServer(error, unavailableText("store footprints"));
  }
}

export interface AltStoresResource {
  payload: CloudAltStoresPayload;
  stale: boolean;
  refreshError: string | null;
}

export async function loadAltStores(
  params: CloudAltStoresParams,
  force = false,
): Promise<AltStoresResource> {
  const result = savedCopyForTransientFailure(
    await storeFootprintsCache.load(cacheKey(params), () => fetchAltStores(params), { force }),
  );
  return {
    payload: result.data,
    stale: result.stale,
    refreshError: result.refreshError ?? null,
  };
}
