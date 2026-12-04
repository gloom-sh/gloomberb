/**
 * Public Gloom Cloud runtime surface for external plugins (`gloomberb/cloud`).
 *
 * Lets external plugins call authenticated Gloom Cloud endpoints, react to
 * sign-in and plan changes, and reuse the shared sign-in / upgrade UI without
 * importing internal client modules.
 */

import { apiClient, type AuthUser } from "../api-client";

export type { AuthUser, PaidCloudPlan } from "../api-client";
export {
  ApiRequestError,
  SHOT_UNAVAILABLE,
  isPermanentClientError,
  isShotRequestRefused,
} from "../api-client/errors";
export {
  resolvePlanAccess,
  useCloudDisplayScope,
  usePlanAccess,
  type PlanAccess,
} from "../api-client/plan-access";
export { CLOUD_QUOTE_DELAY_MINUTES } from "../api-client/plan-rules";
export { CLOUD_PLAN_KEY, proUpgradeHints, useCloudUpgradeAction } from "../plugins/builtin/shared/cloud-upgrade";
export { UpgradeLabel } from "../plugins/builtin/shared/locked-rows";
export { ProWall, SignInWall, type ProWallProps, type SignInWallProps } from "../plugins/builtin/cloud/auth-actions";

/** Calls a Gloom Cloud API path using the active session and renderer transport. */
export function cloudRequest<T>(path: string, init?: RequestInit): Promise<T> {
  return apiClient.requestJson<T>(path, init);
}

/** Whether a Gloom Cloud session credential is currently active. */
export function isCloudSignedIn(): boolean {
  return apiClient.isSignedIn();
}

/** Returns the cached signed-in user, if any. */
export function getCloudUser(): AuthUser | null {
  return apiClient.getCurrentUser();
}

/** Verifies and returns the active Gloom Cloud session user, or null. */
export function getCloudSession(): Promise<AuthUser | null> {
  return apiClient.getSession();
}
