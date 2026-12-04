import { apiClient } from "../../../api-client";
import type { CloudAltStoresParams, CloudAltStoresPayload } from "../../../api-client/altdata";
import { unavailableText } from "../../../components/ui/status";
import { createCloudEndpoint, type CloudResource } from "../shared/cloud-resource";

type AltStoresClient = Pick<typeof apiClient, "getCloudAltStores">;

const endpoint = createCloudEndpoint<CloudAltStoresParams, CloudAltStoresPayload, AltStoresClient>({
  kind: "store-footprints",
  schemaVersion: 1,
  policy: { staleMs: 15 * 60_000, expireMs: 7 * 24 * 60 * 60_000 },
  defaultClient: apiClient,
  key: (params) => [
    params.symbol?.trim().toUpperCase() ?? "",
    params.q?.trim().toLowerCase() ?? "",
    params.country?.trim().toUpperCase() ?? "",
    params.city?.trim().toLowerCase() ?? "",
    String(params.limit ?? 80),
  ].join("|"),
  fetch: (params, client) => client.getCloudAltStores(params),
  unavailableMessage: unavailableText("store footprints"),
});

export const storeFootprintsCache = endpoint.cache;
export type AltStoresResource = CloudResource<CloudAltStoresPayload>;

export const fetchAltStores = (params: CloudAltStoresParams = {}, client: AltStoresClient = apiClient) =>
  endpoint.fetch(params, { client });

export const loadAltStores = (params: CloudAltStoresParams, force = false): Promise<AltStoresResource> =>
  endpoint.load(params, { force });
