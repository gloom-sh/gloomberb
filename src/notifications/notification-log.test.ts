import { describe, expect, test } from "bun:test";
import { buildSoundCommand, createAppNotifier } from "./app-notifier";
import {
  appendNotificationLog,
  attachNotificationLog,
  getNotificationLog,
  type NotificationLogAuth,
} from "./notification-log";

function memoryPluginState() {
  const map = new Map<string, { value: unknown; schemaVersion: number }>();
  return {
    get: <T,>(pluginId: string, key: string, schemaVersion?: number) => {
      const hit = map.get(`${pluginId}:${key}`);
      if (!hit) return null;
      if (schemaVersion !== undefined && hit.schemaVersion !== schemaVersion) return null;
      return { value: hit.value as T, updatedAt: 0 };
    },
    set: (pluginId: string, key: string, value: unknown, schemaVersion = 1) => {
      map.set(`${pluginId}:${key}`, { value, schemaVersion });
    },
  };
}

describe("notification log account scoping", () => {
  test("losing confirmation retires logged toasts, banners and actions while the user is still cached", () => {
    const cached = { id: "acct-a" };
    let confirmed: { id: string } | null = cached;
    let emit = () => {};
    const detach = attachNotificationLog(memoryPluginState(), {
      getCurrentUser: () => cached,
      getConfirmedDisplayUser: () => confirmed,
      subscribeCurrentUser: listener => { emit = listener; return () => {}; },
    });
    let toasts = 0;
    let banners = 0;
    let clicks = 0;
    let click = () => {};
    const notifier = createAppNotifier({
      desktop: null,
      isAppActive: () => false,
      renderToast: request => {
        toasts++;
        click = request.action!.onClick;
        return () => { toasts--; };
      },
      notifyInBackground: () => {
        banners++;
        return () => { banners--; };
      },
    });
    const notice = { refId: "scan:private", body: "Private match", action: { label: "Open", onClick: () => { clicks++; } } };
    try {
      notifier.notify(notice);
      expect([toasts, banners]).toEqual([1, 1]);
      const staleClick = click;
      confirmed = null;
      emit();
      expect(getNotificationLog()).toEqual([]);
      expect([toasts, banners]).toEqual([0, 0]);
      notifier.notify(notice);
      expect(getNotificationLog()).toEqual([]);
      expect([toasts, banners]).toEqual([0, 0]);
      confirmed = { id: "acct-b" };
      emit();
      notifier.notify(notice);
      staleClick();
      expect(clicks).toBe(0);
      expect([toasts, banners]).toEqual([1, 1]);
      click();
      expect(clicks).toBe(1);
      expect([toasts, banners]).toEqual([0, 0]);
    } finally {
      detach();
    }
  });

  test("keeps missed notifications isolated per account across sign-out and sign-in", () => {
    const state = memoryPluginState();
    const listeners = new Set<() => void>();
    let currentUser: { id: string } | null = { id: "acct-a" };
    let changing = false;
    const auth: NotificationLogAuth = {
      subscribeCurrentUser: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getCurrentUser: () => currentUser,
      getConfirmedDisplayUser: () => (changing ? null : currentUser),
      isChangingSession: () => changing,
    };
    const emit = () => {
      for (const listener of listeners) listener();
    };

    const detach = attachNotificationLog(state, auth);
    try {
      appendNotificationLog({ refId: "team:card-1", title: "Alpha Desk", body: "Private invite" }, 100);
      expect(getNotificationLog().map((entry) => entry.refId)).toEqual(["team:card-1"]);

      // Sign out switches to the signed-out bucket without exposing A's notices.
      currentUser = null;
      emit();
      expect(getNotificationLog()).toEqual([]);

      // Account B sees an empty log and stores only its own notices.
      currentUser = { id: "acct-b" };
      emit();
      expect(getNotificationLog()).toEqual([]);
      appendNotificationLog({ refId: "price:alert-b", body: "MSFT above 500" }, 200);
      expect(getNotificationLog().map((entry) => entry.refId)).toEqual(["price:alert-b"]);

      // Mid-transition hides previous notices.
      changing = true;
      emit();
      expect(getNotificationLog()).toEqual([]);

      // Account A signing back in restores A's notices only.
      changing = false;
      currentUser = { id: "acct-a" };
      emit();
      expect(getNotificationLog().map((entry) => entry.refId)).toEqual(["team:card-1"]);
    } finally {
      detach();
    }
  });
});

describe("macOS notification sound allowlist", () => {
  test("allows known macOS system sounds and rejects arbitrary paths or names", () => {
    for (const sound of ["Glass", "Ping", "Hero", "Pop", "Tink"]) {
      expect(buildSoundCommand(sound, "darwin")).toEqual({
        command: "afplay",
        args: [`/System/Library/Sounds/${sound}.aiff`],
      });
    }
    for (const bad of ["", "../../tmp/custom", "Glass/../../x", "CustomSound", "Glass.aiff", "Glass\0"]) {
      expect(buildSoundCommand(bad, "darwin")).toBeNull();
    }
  });
});
