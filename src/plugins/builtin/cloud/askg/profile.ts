import type { AppConfig } from "../../../../types/config";
import { isRecord } from "../../../../utils/guards";

/**
 * What the person wrote about how they invest: the markets they follow,
 * their style, their horizon, how much they want explained. Ask Gloom reads
 * it with every question (`ASKGSessionContext.profile`). It is a setting of
 * the Gloom Cloud plugin, so it is theirs to read, change and clear, and it
 * stays on this device, indexed by the verified account that wrote it.
 */
export const ASK_PROFILE_SETTING = "askProfileSecrets";
/** What the platform keeps of it; more is cut here rather than there. */
const ASK_PROFILE_MAX_CHARACTERS = 600;
/** The plugin whose setting it is. */
export const ASK_PROFILE_CLOUD_PLUGIN_ID = "gloomberb-cloud";

/** A profile as it is kept and sent: one paragraph, bounded; empty when there is nothing to say. */
function cleanAskProfile(value: unknown): string {
  if (typeof value !== "string") return "";
  const text = value.replace(/\s+/g, " ").trim();
  return Array.from(text).slice(0, ASK_PROFILE_MAX_CHARACTERS).join("").trimEnd();
}

function ownedProfiles(config: AppConfig): Record<string, unknown> {
  const saved = config.pluginConfig?.[ASK_PROFILE_CLOUD_PLUGIN_ID]?.[ASK_PROFILE_SETTING];
  return isRecord(saved) ? saved : {};
}

export function askProfile(config: AppConfig, accountId: string | undefined): string {
  if (!accountId) return "";
  const profiles = ownedProfiles(config);
  return Object.hasOwn(profiles, accountId) ? cleanAskProfile(profiles[accountId]) : "";
}

export function hasUnownedAskProfile(config: AppConfig): boolean {
  return !!cleanAskProfile(config.pluginConfig?.[ASK_PROFILE_CLOUD_PLUGIN_ID]?.askProfile);
}

export function saveAskProfile(config: AppConfig, accountId: string, value: string): Record<string, unknown> {
  const next = cleanAskProfile(value);
  const profiles = { ...ownedProfiles(config) };
  if (next) return { ...profiles, [accountId]: next };
  delete profiles[accountId];
  return profiles;
}
