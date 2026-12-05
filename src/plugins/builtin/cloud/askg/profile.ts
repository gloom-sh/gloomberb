import type { AppConfig } from "../../../../types/config";

/**
 * What the person wrote about how they invest: the markets they follow,
 * their style, their horizon, how much they want explained. Ask Gloom reads
 * it with every question (`ASKGSessionContext.profile`). It is a setting of
 * the Gloom Cloud plugin, so it is theirs to read, change and clear, and it
 * goes where their config goes.
 */
export const ASK_PROFILE_SETTING = "askProfile";
/** What the platform keeps of it; more is cut here rather than there. */
const ASK_PROFILE_MAX_CHARACTERS = 600;
/** The plugin whose setting it is. */
export const ASK_PROFILE_CLOUD_PLUGIN_ID = "gloomberb-cloud";

/** A profile as it is kept and sent: one paragraph, bounded; empty when there is nothing to say. */
export function cleanAskProfile(value: unknown): string {
  if (typeof value !== "string") return "";
  const text = value.replace(/\s+/g, " ").trim();
  return Array.from(text).slice(0, ASK_PROFILE_MAX_CHARACTERS).join("").trimEnd();
}

export function askProfile(config: AppConfig): string {
  return cleanAskProfile(config.pluginConfig?.[ASK_PROFILE_CLOUD_PLUGIN_ID]?.[ASK_PROFILE_SETTING]);
}
