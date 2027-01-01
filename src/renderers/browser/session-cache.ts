import type { PersistedAuthUser } from "../../api-client";
import { isValidSessionBinding } from "../../api-client/session-cookie";

const STORAGE_KEY = "gloomberb.web.session-display.v1";

export function readStoredBrowserSessionRecord(
  storage: Pick<Storage, "getItem">,
): { binding: string; user: PersistedAuthUser } | null {
  try {
    const record = JSON.parse(storage.getItem(STORAGE_KEY) ?? "null");
    if (!isValidSessionBinding(record?.binding) || typeof record.user?.id !== "string" || !record.user.id) return null;
    return { binding: record.binding, user: record.user };
  } catch {
    // Intentional ignore: broken display records never restore a user.
    return null;
  }
}

export function readBrowserSessionUser(storage: Pick<Storage, "getItem">, binding: string | null): PersistedAuthUser | null {
  if (!isValidSessionBinding(binding)) return null;
  const record = readStoredBrowserSessionRecord(storage);
  return record?.binding === binding ? record.user : null;
}

export function rememberBrowserSessionUser(storage: Pick<Storage, "setItem" | "removeItem">, binding: string, user: PersistedAuthUser | null): void {
  if (!user?.id || !isValidSessionBinding(binding)) {
    storage.removeItem(STORAGE_KEY);
    return;
  }
  const { id, name, username, emailVerified, plan, effectivePlan, tier, trialEndsAt } = user;
  storage.setItem(STORAGE_KEY, JSON.stringify({ binding, user: { id, name, username, emailVerified, plan, effectivePlan, tier, trialEndsAt } }));
}
