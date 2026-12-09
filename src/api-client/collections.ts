import type { TeamCollection, TeamCollectionItem, TeamCollectionKind } from "./types";
import type { CloudApiRequest } from "./request";

export class CloudCollectionsApi {
  constructor(private readonly request: CloudApiRequest) {}

  async listTeamCollections(teamId: string, signal?: AbortSignal): Promise<TeamCollection[]> {
    const body = await this.request<{ items?: TeamCollection[] }>(`/teams/${encodeURIComponent(teamId)}/collections`, { signal });
    return Array.isArray(body?.items) ? body.items : [];
  }

  async getTeamCollection(teamId: string, collectionId: string, signal?: AbortSignal): Promise<TeamCollection & { items: TeamCollectionItem[] }> {
    return this.request(`/teams/${encodeURIComponent(teamId)}/collections/${encodeURIComponent(collectionId)}`, { signal });
  }

  async createTeamCollection(teamId: string, input: { kind: TeamCollectionKind; name: string; currency?: string | null }): Promise<TeamCollection> {
    return this.request(`/teams/${encodeURIComponent(teamId)}/collections`, {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  async putTeamCollectionItem(
    teamId: string,
    collectionId: string,
    item: {
      symbol: string; exchange?: string | null; quantity?: number | null; note?: string | null;
      /** Left out, the server keeps what it has; a null date clears its date. */
      dateAcquired?: string | null; currency?: string; costFxRate?: number | null; costFxCurrency?: string | null;
    },
    signal?: AbortSignal,
  ): Promise<TeamCollectionItem> {
    return this.request(`/teams/${encodeURIComponent(teamId)}/collections/${encodeURIComponent(collectionId)}/items`, {
      method: "PUT",
      body: JSON.stringify(item),
      signal,
    });
  }

  async removeTeamCollectionItem(teamId: string, collectionId: string, symbol: string, exchange = "", signal?: AbortSignal): Promise<void> {
    const query = exchange ? `?exchange=${encodeURIComponent(exchange)}` : "";
    await this.request(
      `/teams/${encodeURIComponent(teamId)}/collections/${encodeURIComponent(collectionId)}/items/${encodeURIComponent(symbol)}${query}`,
      { method: "DELETE", signal },
    );
  }
}
