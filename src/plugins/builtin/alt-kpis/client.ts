import { apiClient } from "../../../api-client";
import type { CloudAltKpisParams, CloudAltKpisPayload } from "../../../api-client/altdata";
import { unavailableText } from "../../../components/ui/status";
import { createPluginCache, savedCopyForTransientFailure } from "../../../data/plugin-cache";
import { unavailableOnServer } from "../shared/cloud-resource";

export const altKpisCache = createPluginCache<CloudAltKpisPayload>({
  kind: "alt-kpis",
  source: "gloom-cloud",
  schemaVersion: 1,
  policy: { staleMs: 15 * 60_000, expireMs: 7 * 24 * 60 * 60_000 },
});

function cacheKey(params: CloudAltKpisParams): string {
  return [
    params.symbol?.trim().toUpperCase() ?? "",
    params.q?.trim().toLowerCase() ?? "",
    params.metric?.trim().toLowerCase() ?? "",
    params.country?.trim().toUpperCase() ?? "",
    String(params.limit ?? 30),
  ].join("|");
}

export async function fetchAltKpis(
  params: CloudAltKpisParams = {},
  client: Pick<typeof apiClient, "getCloudAltKpis"> = apiClient,
): Promise<CloudAltKpisPayload> {
  try {
    return await client.getCloudAltKpis(params);
  } catch (error) {
    throw unavailableOnServer(error, unavailableText("alternative KPIs"));
  }
}

export interface AltKpisResource {
  payload: CloudAltKpisPayload;
  stale: boolean;
  refreshError: string | null;
}

export async function loadAltKpis(
  params: CloudAltKpisParams,
  force = false,
): Promise<AltKpisResource> {
  const result = savedCopyForTransientFailure(
    await altKpisCache.load(cacheKey(params), () => fetchAltKpis(params), { force }),
  );
  return {
    payload: result.data,
    stale: result.stale,
    refreshError: result.refreshError ?? null,
  };
}
