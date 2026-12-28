import { useContext, useSyncExternalStore } from "react";
import { AppContext } from "../state/app/context";
import { createListenerSet } from "../utils/listeners";
import { getSharedRegistry } from "./registry/shared";
import { withDeadline } from "../utils/async-deadline";
import { telemetryOptedOut } from "../telemetry/crash-reports";
import { GLOOM_CLOUD_PLUGIN_ID, isCloudOff } from "../api-client/cloud-switch";
import { getCloudApiBaseUrl, type CloudApiBaseUrlOptions } from "../api-client/base-url";

/** Host extension point for Gloom Cloud sign-in walls, upgrade prompts, and onboarding cloud steps. */

/** The key for the Gloom Cloud upgrade call to action. */
export const CLOUD_PLAN_KEY = "$";
const SITE_MODE_PATH = "/site-mode";
const SITE_MODE_TIMEOUT_MS = 1_500;

/** Resolves the `/site-mode` endpoint from the same API base URL the rest of the app uses. */
export function cloudSiteModeUrl(options?: CloudApiBaseUrlOptions): string {
  return `${getCloudApiBaseUrl(options).replace(/\/+$/, "")}${SITE_MODE_PATH}`;
}

const providers = new Set<string>();
const listeners = createListenerSet();
let registeredOnce = false;
let hnMode = false;
let siteModeFetched = false;
let version = 0;

function notify(): void {
  version += 1;
  listeners.notify();
}

/** Registers a plugin as providing Gloom Cloud account and upgrade prompts. */
export function registerCloudPrompts(pluginId = GLOOM_CLOUD_PLUGIN_ID): () => void {
  registeredOnce = true;
  providers.add(pluginId);
  notify();
  return () => {
    if (providers.delete(pluginId)) notify();
  };
}

/** Sets whether the site is currently in Hacker News mode (suppresses onboarding upgrade pitches). */
export function setCloudHnMode(enabled: boolean): void {
  if (hnMode === enabled) return;
  hnMode = enabled;
  notify();
}

/** Returns true when Hacker News mode has been reported by the API. */
export function isCloudHnMode(): boolean {
  return hnMode;
}

/** Lightweight, non-blocking check of `/site-mode` run once when Gloom Cloud initializes. */
export async function loadCloudSiteMode(
  fetcher?: (url: string, init?: RequestInit) => Promise<Response>,
): Promise<boolean> {
  if (siteModeFetched || isCloudOff()) return hnMode;
  if (!fetcher && typeof process !== "undefined" && (process.env.NODE_ENV === "test" || telemetryOptedOut(process.env))) {
    return hnMode;
  }
  const doFetch = fetcher ?? ((url: string, init?: RequestInit) => fetch(url, init));
  siteModeFetched = true;
  const controller = new AbortController();
  try {
    const response = await withDeadline(
      doFetch(cloudSiteModeUrl(), { headers: { Accept: "application/json" }, signal: controller.signal }),
      SITE_MODE_TIMEOUT_MS,
      "site-mode timed out",
      (error) => controller.abort(error),
    );
    if (!response.ok) return hnMode;
    const data = await response.json() as { hn?: unknown } | null;
    if (data && typeof data.hn === "boolean") {
      setCloudHnMode(data.hn);
    }
  } catch {
    // Intentional ignore: site-mode is an optional hint and defaults safely to false.
  }
  return hnMode;
}

function isCloudDisabledInList(disabledPlugins: readonly string[] | undefined): boolean {
  return !!disabledPlugins?.includes(GLOOM_CLOUD_PLUGIN_ID);
}

function readRegistryDisabledPlugins(): readonly string[] | undefined {
  const registry = getSharedRegistry();
  if (!registry || typeof registry.getConfig !== "function") return undefined;
  try {
    return registry.getConfig()?.disabledPlugins;
  } catch {
    // A registry before bindHost() throws "getConfig is not bound"; fall back safely.
    return undefined;
  }
}

/** Whether Gloom Cloud prompts (upgrade buttons, paywalls, sign-in CTAs) should render right now. */
export function isCloudPromptsActive(disabledPlugins?: readonly string[]): boolean {
  if (isCloudDisabledInList(disabledPlugins)) return false;
  if (isCloudDisabledInList(readRegistryDisabledPlugins())) return false;
  if (registeredOnce) return providers.size > 0;
  return true;
}

/** Whether onboarding should offer the paid Cloud upgrade step. */
export function isOnboardingUpgradeEnabled(disabledPlugins?: readonly string[]): boolean {
  return isCloudPromptsActive(disabledPlugins) && !hnMode;
}

const subscribeNoop = () => () => {};

function useOptionalDisabledPlugins(): readonly string[] | undefined {
  const app = useContext(AppContext);
  const subscribe = app && "subscribe" in app ? app.subscribe : subscribeNoop;
  const getSnapshot = () => {
    if (!app) return undefined;
    return "getState" in app ? app.getState()?.config?.disabledPlugins : app.state?.config?.disabledPlugins;
  };
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Reactive check for whether Gloom Cloud prompts are currently enabled. */
export function useCloudPromptsActive(): boolean {
  useSyncExternalStore(listeners.subscribe, () => version, () => version);
  const disabledPlugins = useOptionalDisabledPlugins();
  return isCloudPromptsActive(disabledPlugins);
}

/** Reactive check for whether onboarding should show the Cloud upgrade pitch. */
export function useOnboardingUpgradeEnabled(): boolean {
  useSyncExternalStore(listeners.subscribe, () => version, () => version);
  const disabledPlugins = useOptionalDisabledPlugins();
  return isOnboardingUpgradeEnabled(disabledPlugins);
}

/** Returns the standard Pro upgrade footer hint when `active` is truthy and Cloud prompts are enabled. */
export function proUpgradeHints(
  active: unknown,
  onPress: () => void,
  options?: { id?: string; title?: string; key?: string },
): Array<{ id: string; key: string; label: string; title: string; onPress: () => void }> {
  if (!active || !isCloudPromptsActive()) return [];
  return [{
    id: options?.id ?? "upgrade",
    key: options?.key ?? CLOUD_PLAN_KEY,
    label: "upgrade",
    title: options?.title ?? "Upgrade to Pro",
    onPress,
  }];
}

export function resetCloudPromptsForTests(): void {
  providers.clear();
  registeredOnce = false;
  hnMode = false;
  siteModeFetched = false;
  notify();
}
