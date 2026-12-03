const FIRST_PARTY_STORAGE_IDS = {
  "team:names": "private-names",
  "team:brief": "team-brief",
} as const;

const STORAGE_IDS = new Set<string>(Object.values(FIRST_PARTY_STORAGE_IDS));
const PLUGIN_STATE_ID = /^[a-z0-9][a-z0-9._-]{0,119}(?![\s\S])/i;

export function firstPartyTeamStorageId(key: keyof typeof FIRST_PARTY_STORAGE_IDS): string {
  return FIRST_PARTY_STORAGE_IDS[key];
}

export function assertPluginStateId(id: unknown): asserts id is string {
  if (typeof id !== "string" || !PLUGIN_STATE_ID.test(id) || STORAGE_IDS.has(id.toLowerCase())) {
    throw new Error("Plugin state id is invalid or reserved.");
  }
}
