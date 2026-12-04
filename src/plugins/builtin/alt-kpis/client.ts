import { apiClient } from "../../../api-client";
import type { CloudAltKpisParams, CloudAltKpisPayload } from "../../../api-client/altdata";
import { unavailableText } from "../../../components/ui/status";
import { createCloudEndpoint, type CloudResource } from "../shared/cloud-resource";

type AltKpisClient = Pick<typeof apiClient, "getCloudAltKpis">;

const endpoint = createCloudEndpoint<CloudAltKpisParams, CloudAltKpisPayload, AltKpisClient>({
  kind: "alt-kpis",
  schemaVersion: 1,
  policy: { staleMs: 15 * 60_000, expireMs: 7 * 24 * 60 * 60_000 },
  defaultClient: apiClient,
  key: (params) => [
    params.symbol?.trim().toUpperCase() ?? "",
    params.q?.trim().toLowerCase() ?? "",
    params.metric?.trim().toLowerCase() ?? "",
    params.country?.trim().toUpperCase() ?? "",
    String(params.limit ?? 30),
  ].join("|"),
  fetch: (params, client) => client.getCloudAltKpis(params),
  unavailableMessage: unavailableText("alternative KPIs"),
});

export const altKpisCache = endpoint.cache;
export type AltKpisResource = CloudResource<CloudAltKpisPayload>;

export const fetchAltKpis = (params: CloudAltKpisParams = {}, client: AltKpisClient = apiClient) =>
  endpoint.fetch(params, { client });

export const loadAltKpis = (params: CloudAltKpisParams, force = false): Promise<AltKpisResource> =>
  endpoint.load(params, { force });
