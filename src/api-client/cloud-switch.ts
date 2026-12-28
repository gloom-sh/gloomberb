import { createListenerSet } from "../utils/listeners";
import { getCloudApiBaseUrl } from "./base-url";

/**
 * The Gloom Cloud plugin's switch, as the clients that reach the service read it. While the plugin is
 * off this process sends the service nothing: every request, probe, image and socket asks here first.
 */

export const GLOOM_CLOUD_PLUGIN_ID = "gloomberb-cloud";
export const CLOUD_OFF_MESSAGE = "Gloom Cloud is off. Turn it on in Plugins to load this.";

/** A request that was not sent because Gloom Cloud is off. */
export class CloudOffError extends Error {
  constructor() {
    super(CLOUD_OFF_MESSAGE);
    this.name = "CloudOffError";
  }
}

let off = false;
let missed = false;
const listeners = createListenerSet();

/** Follows the config the process runs on: called where one is loaded, saved, or changed. */
export function applyCloudSwitch(config: { disabledPlugins?: readonly string[] }): void {
  const next = config.disabledPlugins?.includes(GLOOM_CLOUD_PLUGIN_ID) ?? false;
  if (off === next) return;
  off = next;
  listeners.notify();
}

export function isCloudOff(): boolean {
  return off;
}

export function assertCloudOn(): void {
  if (!off) return;
  missed = true;
  throw new CloudOffError();
}

/** Notes that something went without data because Gloom Cloud is off; nothing when it is on. */
export function noteCloudOffMiss(): void {
  if (off) missed = true;
}

/** Whether anything went without data because Gloom Cloud is off: a command says so once it ends. */
export function cloudOffMissed(): boolean {
  return off && missed;
}

/** Calls `listener` each time the switch turns. */
export function onCloudSwitch(listener: () => void): () => void {
  return listeners.subscribe(listener);
}

/** Whether `url` is an address on the Gloom Cloud API that must not be requested now. */
export function isBlockedCloudUrl(url: string | URL): boolean {
  if (!off) return false;
  try {
    const blocked = new URL(url).origin === new URL(getCloudApiBaseUrl()).origin;
    if (blocked) missed = true;
    return blocked;
  } catch {
    // Intentional ignore: an address that does not parse reaches no service.
    return false;
  }
}

export function resetCloudSwitchForTests(): void {
  off = false;
  missed = false;
}
