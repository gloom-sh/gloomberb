import { apiClient } from "../../../api-client";
import type { CloudAltLocalNewsParams, CloudAltLocalNewsPayload } from "../../../api-client/altdata";
import { unavailableText } from "../../../components/ui/status";
import { createPluginCache, savedCopyForTransientFailure } from "../../../data/plugin-cache";
import { unavailableOnServer } from "../shared/cloud-resource";

export const localNewsCache = createPluginCache<CloudAltLocalNewsPayload>({
  kind: "local-news",
  source: "gloom-cloud",
  schemaVersion: 1,
  policy: { staleMs: 5 * 60_000, expireMs: 3 * 24 * 60 * 60_000 },
});

function cacheKey(params: CloudAltLocalNewsParams): string {
  return [
    params.symbol?.trim().toUpperCase() ?? "",
    params.q?.trim().toLowerCase() ?? "",
    params.country?.trim().toUpperCase() ?? "",
    String(params.limit ?? 80),
  ].join("|");
}

export async function fetchAltLocalNews(
  params: CloudAltLocalNewsParams = {},
  client: Pick<typeof apiClient, "getCloudAltLocalNews"> = apiClient,
): Promise<CloudAltLocalNewsPayload> {
  try {
    return await client.getCloudAltLocalNews(params);
  } catch (error) {
    throw unavailableOnServer(error, unavailableText("local financial press"));
  }
}

export interface AltLocalNewsResource {
  payload: CloudAltLocalNewsPayload;
  stale: boolean;
  refreshError: string | null;
}

export async function loadAltLocalNews(
  params: CloudAltLocalNewsParams,
  force = false,
): Promise<AltLocalNewsResource> {
  const result = savedCopyForTransientFailure(
    await localNewsCache.load(cacheKey(params), () => fetchAltLocalNews(params), { force }),
  );
  return {
    payload: result.data,
    stale: result.stale,
    refreshError: result.refreshError ?? null,
  };
}
