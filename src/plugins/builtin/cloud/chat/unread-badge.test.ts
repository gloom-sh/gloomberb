import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { apiClient, setCloudApiFetchTransport, type ChatChannel, type ChatChannelState, type ChatMessage, type ChatNotification } from "../../../../api-client";
import { createAppNotifier } from "../../../../notifications/app-notifier";
import { createBrowserNotifications } from "../../../../renderers/browser/notifications";
import { installTestWebSocket, verifiedUser } from "../../../../test-support/cloud-api";
import { MemoryPluginPersistence } from "../../../../test-support/plugin-persistence";
import { createDefaultConfig } from "../../../../types/config";
import type { AppNotificationRequest } from "../../../../types/plugin";
import { createToastStore } from "../../../../ui/toast";
import { getPreferredChatOpenChannelId, LAST_VISITED_CHAT_CHANNEL_KEY, mountedChatChannelFallback } from "./channels";
import { ChatController } from "./controller";
import { arrivingForYou, unreadForYou, unreadTotal, watchUnreadBadge } from "./unread-badge";

const ME = { id: "u-me", username: "ada", emailVerified: true };
const BO = { id: "u-bo", username: "bo", displayName: "Bo" };
const CY = { id: "u-cy", username: "cy", displayName: "Cy" };

const channel = (id: string, kind: ChatChannel["kind"]): ChatChannel => ({
  id,
  name: id,
  kind,
  created_at: "2026-01-05T09:00:00.000Z",
  ...(kind === "direct" ? { dmUser: BO } : {}),
});

let sequence = 0;
function message(channelId: string, content: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  sequence += 1;
  return {
    id: `m${sequence}`,
    channelId,
    content,
    replyToId: null,
    replyTo: null,
    createdAt: new Date(Date.UTC(2026, 0, 5, 10) + sequence * 1_000).toISOString(),
    user: BO,
    ...extra,
  };
}

const PLAIN = "lunch at noon";
const MENTION = "@ada lunch at noon";
const reply = (channelId: string) => message(channelId, PLAIN, {
  replyToId: "mine",
  replyTo: { content: "when?", user: { id: ME.id, username: ME.username } },
});

const controllers: ChatController[] = [];
afterEach(() => {
  for (const controller of controllers.splice(0)) controller.dispose();
  mock.restore();
});

/** The app with one conversation, read through its first message, as the account's saved state has it. */
async function openApp(kind: ChatChannel["kind"], notificationsEnabled: boolean, options: {
  /** Written since the account last read it, newest last. */
  unread?: ChatMessage[];
  others?: { watched?: boolean; channel: ChatChannel; unreadCount: number; notificationsEnabled: boolean }[];
  neverRead?: boolean;
  bindComposerToApiSession?: boolean;
  deferCatalog?: boolean;
  /** The app was open before and still holds the conversation up to the last message read. */
  heldFrom?: ChatMessage[];
} = {}) {
  const id = "talk";
  const readMessage = message(id, "hello", { id: "read", createdAt: "2026-01-05T09:30:00.000Z" });
  const unread = options.unread ?? [];
  const history = options.neverRead ? unread : [readMessage, ...unread];
  const state: ChatChannelState = {
    channelId: id,
    notificationsEnabled,
    lastReadMessageId: options.neverRead ? null : readMessage.id,
    unreadCount: unread.length,
  };
  const chatState = spyOn(apiClient, "getChatState").mockImplementation(async () => ({
    channels: [channel("everyone", "public"), channel(id, kind), ...(options.others ?? []).map((entry) => entry.channel)],
    onlineCount: 1,
    channelStates: [state, ...(options.others ?? []).map((entry) => ({
      channelId: entry.channel.id,
      watched: entry.watched,
      notificationsEnabled: entry.notificationsEnabled,
      lastReadMessageId: "read",
      unreadCount: entry.unreadCount,
    }))],
    notifications: [],
    blockedUserIds: [],
  }));
  spyOn(apiClient, "getMessages").mockImplementation(async (channelId, query) => {
    if (channelId !== id) return [];
    const after = history.findIndex((entry) => entry.id === query?.after);
    return after < 0 ? history : history.slice(after + 1);
  });
  spyOn(apiClient, "getChatMentionCandidates").mockResolvedValue([]);
  const connected: string[] = [];
  const closed: string[] = [];
  spyOn(apiClient, "connectChannel").mockImplementation((channelId) => {
    connected.push(channelId);
    return { send: async () => { throw new Error("nothing is sent here"); }, close() { closed.push(channelId); } };
  });
  const acknowledged = spyOn(apiClient, "markChatNotificationsDelivered").mockResolvedValue(undefined as never);
  spyOn(apiClient, "getUnseenChatNotificationIds").mockImplementation(async (ids) => ids);

  const controller = new ChatController({ bindComposerToApiSession: options.bindComposerToApiSession });
  controllers.push(controller);
  if (options.bindComposerToApiSession) controller.attachPersistence(new MemoryPluginPersistence());
  const alerts: AppNotificationRequest[] = [];
  controller.setNotifier((request) => {
    alerts.push(request);
    return { toastVisible: true, desktopRequested: request.desktop === "when-inactive" } as never;
  });
  const badges: string[] = [];
  watchUnreadBadge({
    controller,
    setBadge: (label) => { badges.push(label); },
  });
  controller.trackUnreadPeople();
  controller["setSessionUser"](ME);
  if (options.heldFrom) {
    const held = controller["ensureChannelState"](id);
    held.messages = options.heldFrom;
    held.lastCursor = options.heldFrom.at(-1)!.id;
  }
  if (!options.deferCatalog) await controller.refreshChatState();
  await Bun.sleep(0);

  return {
    controller,
    chatState,
    alerts,
    acknowledged,
    connected,
    closed,
    history,
    /** The message comes in live, as the server announces it to this reader. */
    receive(type: ChatNotification["type"], incoming: ChatMessage) {
      controller["handleChatNotification"]({
        id: `n-${incoming.id}`, type, channelId: id, messageId: incoming.id, createdAt: incoming.createdAt, message: incoming,
      });
    },
    /** What the status bar, the app badge, the Unread list and Chat's own shortcut show. */
    shown() {
      const snapshot = controller.getSnapshot();
      const { latest, people } = unreadForYou(snapshot);
      const arriving = arrivingForYou(snapshot, controller.statusPreview.get());
      return {
        chip: latest && `${latest.direct ? "✉" : "@"} ${latest.senderName}`,
        people,
        total: unreadTotal(snapshot),
        badge: badges.at(-1) ?? "",
        arriving: arriving && `${arriving.direct ? "✉" : "@"} ${arriving.senderName}: ${arriving.text}`,
        inbox: controller.listUnreadInbox().map((item) => [item.channelId, item.unreadCount, item.preview?.content ?? null]),
        opens: getPreferredChatOpenChannelId(createDefaultConfig("/tmp/unused"), snapshot),
      };
    },
  };
}

const NOTHING = { chip: null, people: 0, total: 0, badge: "", arriving: null, inbox: [], opens: "everyone" };

describe("a muted DM or group chat", () => {
  for (const kind of ["direct", "group"] as const) {
    test(`${kind}: a plain message shows nowhere and raises nothing, in front or in the background`, async () => {
      const app = await openApp(kind, false, { unread: [message("talk", PLAIN)] });
      expect(app.shown()).toEqual(NOTHING);

      app.controller.statusPreview.attach(() => true);
      app.receive("channel", message("talk", "still there?"));
      app.controller.setAppActive(false);
      app.controller["alerts"].backgroundDelayMs = 0;
      app.receive("channel", message("talk", "hm"));
      await Bun.sleep(5);

      expect(app.alerts).toEqual([]);
      expect(app.shown()).toEqual(NOTHING);
      // The server hears an app has them, so it does not offer them again, and that nobody has seen them.
      expect(app.acknowledged.mock.calls.map(([, options]) => options)).toEqual([{ seen: false }, { seen: false }]);
      // The conversation itself still holds them: it is read live and its row in Chat is unread.
      expect(app.connected).toContain("talk");
      expect(app.controller.getSnapshot().channelStates.find((state) => state.channelId === "talk")?.unreadCount).toBe(3);
    });

    test(`${kind}: a mention and a reply still reach you, as from a channel`, async () => {
      const app = await openApp(kind, false, { unread: [message("talk", PLAIN), message("talk", MENTION), message("talk", "and bring Cy")] });
      expect(app.shown()).toEqual({
        chip: "@ bo", people: 1, total: 0, badge: "", arriving: null, inbox: [["talk", 1, MENTION]], opens: "talk",
      });

      app.controller.statusPreview.attach(() => true);
      app.receive("reply", { ...reply("talk"), user: CY });
      expect(app.shown()).toEqual({
        chip: "@ cy", people: 2, total: 0, badge: "", arriving: `@ cy: ${PLAIN}`, inbox: [["talk", 2, PLAIN]], opens: "talk",
      });
    });

    test(`${kind}: a mention in one never read reaches you too`, async () => {
      const app = await openApp(kind, false, { neverRead: true });
      app.receive("channel", message("talk", PLAIN));
      app.receive("mention", message("talk", MENTION));
      expect(app.alerts.map((alert) => alert.body)).toEqual([expect.stringContaining("bo")]);
      expect(app.shown()).toMatchObject({ chip: "@ bo", people: 1, total: 0, badge: "", inbox: [["talk", 1, MENTION]] });
    });
  }

  test("muting takes down a message just arrived, unless it mentions you", async () => {
    const answer = Promise.withResolvers<ChatChannelState>();
    const app = await openApp("group", true);
    spyOn(apiClient, "updateChatChannelState").mockImplementation(() => answer.promise);
    app.controller.statusPreview.attach(() => true);
    app.receive("channel", message("talk", PLAIN));
    expect(app.shown()).toMatchObject({ chip: "✉ bo", arriving: `✉ bo: ${PLAIN}`, badge: "1" });
    app.controller.setChannelNotificationsEnabled("talk", false);
    expect(app.shown()).toEqual(NOTHING);

    app.controller.setChannelNotificationsEnabled("talk", true);
    app.receive("mention", message("talk", MENTION));
    expect(app.shown()).toMatchObject({ arriving: `✉ bo: ${MENTION}` });
    app.controller.setChannelNotificationsEnabled("talk", false);
    expect(app.shown()).toMatchObject({ chip: "@ bo", total: 0, arriving: `@ bo: ${MENTION}` });
  });

  test("a message still waiting for its background banner is dropped once the conversation is muted", async () => {
    const app = await openApp("direct", true);
    app.controller.setAppActive(false);
    app.controller["alerts"].backgroundDelayMs = 5;
    app.receive("channel", message("talk", PLAIN));
    app.controller["applyChannelState"]({ channelId: "talk", notificationsEnabled: false, lastReadMessageId: "read", unreadCount: 1 });
    await Bun.sleep(20);
    expect(app.alerts).toEqual([]);
  });

  test("Chat opens on an unread conversation or channel before a muted one", async () => {
    const others = (kind: ChatChannel["kind"]) => [{ channel: channel("other", kind), unreadCount: 1, notificationsEnabled: kind === "group" }];
    const plain = [message("talk", PLAIN), message("talk", PLAIN)];
    expect((await openApp("group", false, { unread: plain, others: others("public") })).shown().opens).toBe("other");
    const mentioned = [message("talk", MENTION), message("talk", MENTION)];
    expect((await openApp("group", false, { unread: mentioned, others: others("group") })).shown().opens).toBe("other");
    expect((await openApp("group", false, { unread: mentioned, others: others("public") })).shown().opens).toBe("talk");
  });
});

describe("everywhere else", () => {
  test("a first DM from a new channel reaches both badges and a read elsewhere clears them on reconnect", async () => {
    const others: { channel: ChatChannel; unreadCount: number; notificationsEnabled: boolean }[] = [];
    const app = await openApp("public", false, { others });
    const first = message("new-dm", PLAIN);
    const dm = { channel: channel(first.channelId, "direct"), unreadCount: 1, notificationsEnabled: true };
    others.push(dm);
    app.controller["handleChatNotification"]({
      id: "new", type: "channel", channelId: first.channelId, messageId: first.id, createdAt: first.createdAt, message: first,
    });
    await Bun.sleep(0);
    expect(app.shown()).toMatchObject({ total: 1, badge: "1" });
    dm.unreadCount = 0;
    app.controller["resyncConnectedChannels"]();
    await Bun.sleep(0);
    expect(app.shown()).toMatchObject({ total: 0, badge: "" });
  });

  test("both badges count watched rooms and DM partners once, even with many unread messages", async () => {
    const app = await openApp("direct", true, { unread: [message("talk", PLAIN)], others: [
      { channel: channel("duplicate", "direct"), unreadCount: 31, notificationsEnabled: true },
      { channel: { ...channel("cy", "direct"), dmUser: CY }, unreadCount: 7, notificationsEnabled: true },
      { channel: channel("desk", "public"), unreadCount: 120, notificationsEnabled: false, watched: true },
      { channel: channel("other", "public"), unreadCount: 40, notificationsEnabled: false, watched: false },
      { channel: channel("team", "team"), unreadCount: 9, notificationsEnabled: true },
    ] });
    expect(app.connected).toContain("desk");
    expect(app.shown()).toMatchObject({ total: 4, badge: "4" });
    spyOn(apiClient, "updateChatChannelState").mockImplementation(() => new Promise(() => {}));
    app.controller.setChannelNotificationsEnabled("desk", false);
    expect(app.shown()).toMatchObject({ total: 3, badge: "3" });
  });

  for (const kind of ["direct", "group"] as const) {
    test(`${kind} with notifications on: every message is for you`, async () => {
      const app = await openApp(kind, true, { unread: [message("talk", PLAIN)] });
      expect(app.shown()).toEqual({
        chip: "✉ bo", people: 1, total: 1, badge: "1", arriving: null, inbox: [["talk", 1, PLAIN]], opens: "talk",
      });
      app.receive("channel", message("talk", "still there?"));
      expect(app.alerts).toHaveLength(1);
      expect(app.shown()).toMatchObject({ chip: "✉ bo", total: 1, inbox: [["talk", 2, "still there?"]] });
    });

    test(`${kind}: catching up at launch adds nothing to the server's count`, async () => {
      const heldFrom = [message("talk", "seen before", { id: "old", createdAt: "2026-01-05T09:00:00.000Z" })];
      const app = await openApp(kind, true, { heldFrom, unread: [message("talk", PLAIN)] });
      expect(app.shown()).toMatchObject({ chip: "✉ bo", total: 1, inbox: [["talk", 1, PLAIN]] });
      // Read on another device since: "read" is newer than what this one holds.
      expect((await openApp(kind, true, { heldFrom })).shown()).toEqual(NOTHING);
    });

    test(`${kind} you just started notifies before the account's state is read again`, async () => {
      const app = await openApp("public", false);
      await app.controller["channelCatalog"].openConversation(async () => channel("talk-new", kind), () => true);
      expect(app.controller.getSnapshot().channelStates.find((state) => state.channelId === "talk-new")?.notificationsEnabled).toBe(true);
    });
  }

  for (const kind of ["public", "team"] as const) {
    test(`${kind} channel with notifications off, as it starts: chatter stays in the inbox, only a mention is for you`, async () => {
      const app = await openApp(kind, false, { unread: [message("talk", PLAIN)] });
      expect(app.shown()).toEqual({
        chip: null, people: 0, total: 0, badge: "", arriving: null, inbox: [["talk", 1, null]], opens: "talk",
      });
      const mention = message("talk", MENTION);
      app.history.push(mention);
      app.receive("mention", mention);
      // Who it is from is read from the server: this device does not hold the channel's last read message.
      await Bun.sleep(0);
      expect(app.shown()).toMatchObject({ chip: "@ bo", people: 1, total: 0, badge: "", inbox: [["talk", 2, null]] });
    });
  }

  test("verified A-to-B account switch retires queued and in-flight private chat alerts before they can show in B's workspace", async () => {
    const USER_B = { id: "u-other", username: "ben", emailVerified: true };
    const app = await openApp("direct", true);
    app.controller.statusPreview.attach(() => true);

    // Show an in-foreground preview for A, then move to background so the next DM queues and starts an unseen check.
    app.receive("channel", message("talk", "A foreground secret"));
    expect(app.controller.statusPreview.get()?.text).toBe("A foreground secret");
    app.alerts.length = 0;
    app.acknowledged.mockClear();

    const unseenInFlight = Promise.withResolvers<string[]>();
    const unseenStarted = Promise.withResolvers<void>();
    const unseenReject = Promise.withResolvers<string[]>();
    const unseenRejectStarted = Promise.withResolvers<void>();
    let unseenCalls = 0;
    spyOn(apiClient, "getUnseenChatNotificationIds").mockImplementation((ids) => {
      unseenCalls += 1;
      if (unseenCalls === 1) {
        unseenStarted.resolve();
        return unseenInFlight.promise;
      }
      if (unseenCalls === 2) {
        unseenRejectStarted.resolve();
        return unseenReject.promise;
      }
      return Promise.resolve(ids);
    });

    app.controller.setAppActive(false);
    app.controller["alerts"].backgroundDelayMs = 0;
    const inFlightMessage = message("talk", "A private DM in flight");
    const failingMessage = message("talk", "A private DM fallback error");
    app.receive("channel", inFlightMessage);
    app.receive("channel", failingMessage);
    await Promise.all([unseenStarted.promise, unseenRejectStarted.promise]);

    // Queue a third notification whose background delay timer has not fired yet.
    app.controller["alerts"].backgroundDelayMs = 20;
    const queuedMessage = message("talk", "A queued timer DM");
    app.receive("channel", queuedMessage);

    // Verified-to-verified account switch A -> B via refreshSession (no signed-out intermediate state).
    spyOn(apiClient, "getSession").mockResolvedValue(USER_B as never);
    spyOn(apiClient, "getChatState").mockResolvedValue({
      channels: [channel("everyone", "public"), channel("dm-b", "direct")],
      onlineCount: 1,
      channelStates: [{
        channelId: "dm-b",
        notificationsEnabled: true,
        lastReadMessageId: null,
        unreadCount: 0,
      }],
      notifications: [],
    });

    await app.controller.refreshSession();
    expect(app.controller.getSnapshot().user?.id).toBe(USER_B.id);
    // A's foreground preview was dismissed and A's private channel was replaced by B's state.
    expect(app.controller.statusPreview.get()).toBeNull();
    expect(app.controller.getChannels().some((entry) => entry.id === "talk")).toBe(false);

    // Settle A's first in-flight unread check while inactive (toast/desktop path), then the error fallback while active (status preview path).
    unseenInFlight.resolve([`n-${inFlightMessage.id}`]);
    await Bun.sleep(0);
    expect(app.alerts).toEqual([]);
    expect(app.controller.statusPreview.get()).toBeNull();

    app.controller.setAppActive(true);
    unseenReject.reject(new Error("network failure"));
    await Bun.sleep(35);

    expect(app.alerts).toEqual([]);
    expect(app.controller.statusPreview.get()).toBeNull();
    expect(app.acknowledged).not.toHaveBeenCalled();

    // B's own incoming notification still presents normally.
    const msgB = message("dm-b", "hello B");
    app.controller["handleChatNotification"]({
      id: `n-${msgB.id}`,
      type: "channel",
      channelId: "dm-b",
      messageId: msgB.id,
      createdAt: msgB.createdAt,
      message: msgB,
    });
    expect(app.controller.statusPreview.get()?.text).toBe("hello B");
  });

  async function showPrivateAlerts(app: Awaited<ReturnType<typeof openApp>>) {
    const toastStore = createToastStore();
    let appActive = true;
    const focus = mock(() => {});
    const opened: Array<[string, string]> = [];
    const banners: Array<{
      title: string;
      options: NotificationOptions;
      onclick: Notification["onclick"];
      onclose?: Notification["onclose"];
      closed: boolean;
      close(): void;
    }> = [];
    class FakeNotification {
      static permission: NotificationPermission = "granted";
      static requestPermission = async (): Promise<NotificationPermission> => "granted";
      onclick: Notification["onclick"] = null;
      onclose: Notification["onclose"] = null;
      closed = false;
      constructor(public title: string, public options: NotificationOptions) {
        banners.push(this);
      }
      close() {
        this.closed = true;
      }
    }
    const browserNotifs = createBrowserNotifications({
      getApi: () => FakeNotification as never,
      getStorage: () => ({
        getItem: () => "1",
        setItem: () => {},
        removeItem: () => {},
      }),
      isActive: () => appActive,
      focus,
    });
    const notifier = createAppNotifier({
      isAppActive: () => appActive,
      renderToast: (notification) => {
        const id = toastStore.info(notification.body, {
          title: notification.title,
          duration: 0,
          action: notification.action,
        });
        return () => {
          if (id != null) toastStore.dismiss(id);
        };
      },
      desktop: null,
      notifyInBackground: browserNotifs.notify,
    });
    app.controller.setNotifier(notifier.notify, (channelId, messageId) => {
      opened.push([channelId, messageId]);
    });

    // 1. Present a foreground private DM toast while A is active (no statusPreview attached).
    app.receive("channel", message("talk", "A foreground toast secret"));
    expect(toastStore.getSnapshot()).toHaveLength(1);
    expect(toastStore.getSnapshot()[0]?.body).toContain("A foreground toast secret");

    const detachPreview = app.controller.statusPreview.attach(() => true);
    app.receive("channel", message("talk", "A status secret"));
    expect(app.controller.statusPreview.get()?.text).toBe("A status secret");

    // 2. Present a background browser Notification banner while A is inactive.
    appActive = false;
    app.controller.setAppActive(false);
    app.controller["alerts"].backgroundDelayMs = 0;
    app.receive("channel", message("talk", "A background banner secret"));
    await Bun.sleep(10);
    expect(banners).toHaveLength(1);
    expect(banners[0]?.options.body).toContain("A background banner secret");
    expect(banners[0]?.closed).toBe(false);
    expect(toastStore.getSnapshot()).toHaveLength(2);
    const staleBannerOnClick = banners[0]!.onclick;

    return { toastStore, opened, banners, staleBannerOnClick, focus, detachPreview, activate: () => { appActive = true; } };
  }

  test("verified A-to-B account switch dismisses already-rendered private chat toasts and browser banners", async () => {
    const USER_B = { id: "u-other", username: "ben", emailVerified: true };
    const app = await openApp("direct", true);
    const { toastStore, opened, banners, staleBannerOnClick, activate, detachPreview } = await showPrivateAlerts(app);
    // 3. Verified A -> verified B switch via refreshSession dismisses both rendered toasts and the browser banner.
    spyOn(apiClient, "getSession").mockResolvedValue(USER_B as never);
    spyOn(apiClient, "getChatState").mockResolvedValue({
      channels: [channel("everyone", "public"), channel("dm-b", "direct")],
      onlineCount: 1,
      channelStates: [{
        channelId: "dm-b",
        notificationsEnabled: true,
        lastReadMessageId: null,
        unreadCount: 0,
      }],
      notifications: [],
    });

    activate();
    await app.controller.refreshSession();
    app.controller.setAppActive(true);
    expect(app.controller.getSnapshot().user?.id).toBe(USER_B.id);
    expect(toastStore.getSnapshot()).toEqual([]);
    expect(banners[0]?.closed).toBe(true);
    expect(banners[0]?.onclick).toBeNull();
    // Even if a stale click callback reference fired late, it cannot open A's DM.
    staleBannerOnClick?.call(banners[0] as never, new Event("click"));
    expect(opened).toEqual([]);

    detachPreview();
    // 4. B's own toast renders cleanly after the switch.
    const msgB = message("dm-b", "B fresh toast");
    app.controller["handleChatNotification"]({
      id: `n-${msgB.id}`,
      type: "channel",
      channelId: "dm-b",
      messageId: msgB.id,
      createdAt: msgB.createdAt,
      message: msgB,
    });
    expect(toastStore.getSnapshot()).toHaveLength(1);
    expect(toastStore.getSnapshot()[0]?.body).toContain("B fresh toast");
  });

  test("a mounted DM cannot follow its reader across accounts or block the next reader's background refresh", async () => {
    const previousSocket = globalThis.WebSocket;
    installTestWebSocket();
    apiClient.setCookieSessionMode(true);
    apiClient.restoreCachedUser(ME);
    const userB = { ...verifiedUser, id: "u-other", username: "ben" };
    setCloudApiFetchTransport(async () => Response.json({ user: userB }));
    const heldA = Promise.withResolvers<ChatMessage[]>();
    const heldB = Promise.withResolvers<ChatMessage[]>();
    const catalogStarted = Promise.withResolvers<void>();
    const catalog = Promise.withResolvers<Awaited<ReturnType<typeof apiClient.getChatState>>>();
    const everyone = channel("everyone", "public");
    const dm = channel("dm:only-a", "direct");
    try {
      const app = await openApp("public", false, {
        bindComposerToApiSession: true,
        others: [dm, channel("queued", "public")].map(channel => ({ channel, unreadCount: 0, notificationsEnabled: false })),
      });
      const { controller } = app;
      const detach = controller.attachChannelView(dm.id, false);
      const fallback = () => {
        const snapshot = controller.getSnapshot(dm.id);
        return mountedChatChannelFallback(dm.id, snapshot.channels, snapshot.channelsLoading, snapshot.privateChannelsLoaded);
      };
      expect(fallback()).toBeNull();
      expect(app.connected).toContain(dm.id);

      // Occupy both background slots and leave another read waiting.
      const reads = spyOn(apiClient, "getMessages").mockImplementation(() => heldA.promise);
      reads.mockClear();
      const shared = controller["ensureChannelState"](everyone.id);
      shared.messages = [message(everyone.id, "A cached")];
      shared.reachedOldestMessage = false;
      const olderA = controller.loadOlderMessages();
      const background = (id: string) => controller["messageLoading"].runMessagesRefresh(id, { background: true, showLoading: true });
      const latestA = background(everyone.id);
      const otherA = background("talk");
      const queuedA = background("queued");
      expect(reads.mock.calls.map(([id]) => id)).toEqual(["everyone", "everyone", "talk"]);
      const mentions = spyOn(apiClient, "getChatMentionCandidates").mockResolvedValue([]);
      mentions.mockClear();
      app.connected.length = 0;
      app.chatState.mockImplementation(() => {
        catalogStarted.resolve();
        return catalog.promise;
      });
      apiClient.waitForCookieIdentity();
      const switching = controller.refreshExternalSession();
      await catalogStarted.promise;
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(userB.id);
      expect(app.closed).toContain(dm.id);
      expect(controller.getSnapshot(dm.id).composerScope).toBeNull();
      expect(fallback()).toBeNull();
      expect(shared.refreshMessagesPromise).toBeNull();
      expect(shared.loadOlderMessagesPromise).toBeNull();
      expect(shared.olderMessagesLoading).toBe(false);
      expect(shared.messagesLoading).toBe(false);
      reads.mockClear();
      const firstB = Array.from({ length: 50 }, () => message(everyone.id, "B latest"));
      reads.mockResolvedValueOnce(firstB).mockImplementation(() => heldB.promise);

      const remount = controller.attachChannelView(dm.id, false);
      controller.ensureConnection(dm.id);
      await controller.refreshChannelMessages(dm.id);
      expect(reads).not.toHaveBeenCalled();
      const stateB = { channels: [everyone], onlineCount: 1, channelStates: [], notifications: [] };
      app.chatState.mockResolvedValue(stateB);
      catalog.resolve(stateB);
      await switching;
      expect(fallback()).toBe("everyone");
      expect(controller.getSnapshot(dm.id).composerScope).toBeNull();
      expect(reads.mock.calls.map(([id]) => id)).toEqual(["everyone"]);
      await shared.refreshMessagesPromise;
      expect(controller.getSnapshot().messages.map(entry => entry.id)).toEqual(firstB.map(entry => entry.id));

      // A settles while B has both a second refresh and an older page in flight.
      const latestB = controller.refreshMessages();
      const olderB = controller.loadOlderMessages();
      const latestSlot = shared.refreshMessagesPromise;
      const olderSlot = shared.loadOlderMessagesPromise;
      expect(latestSlot).not.toBeNull();
      expect(olderSlot).not.toBeNull();
      heldA.resolve([message(everyone.id, "A late")]);
      await Promise.all([latestA, olderA, otherA, queuedA]);
      expect(shared.refreshMessagesPromise).toBe(latestSlot);
      expect(shared.loadOlderMessagesPromise).toBe(olderSlot);
      expect(shared.messagesLoading).toBe(true);
      expect(shared.olderMessagesLoading).toBe(true);
      expect(controller.getSnapshot().messages.map(entry => entry.id)).toEqual(firstB.map(entry => entry.id));
      heldB.resolve([]);
      await Promise.all([latestB, olderB]);
      expect(shared.messagesLoading).toBe(false);
      expect(shared.olderMessagesLoading).toBe(false);
      expect(controller.getSnapshot().messagesError).toBeNull();

      const realtime = controller["realtime"]["options"];
      expect(realtime.getSafetyRefreshChannelIds()).toEqual(["everyone"]);
      await realtime.runSafetyRefresh(dm.id);
      realtime.resyncChannels();
      await Bun.sleep(0);
      expect(app.connected).toEqual(["everyone"]);
      expect(reads.mock.calls.map(([id]) => id)).toEqual(["everyone", "everyone", "everyone", "everyone"]);
      expect(mentions).not.toHaveBeenCalled();
      remount();
      detach();
    } finally {
      heldA.resolve([]);
      heldB.resolve([]);
      catalog.resolve({ channels: [everyone], onlineCount: 1, channelStates: [], notifications: [] });
      setCloudApiFetchTransport(null);
      apiClient.setSessionToken(null);
      apiClient.setCookieSessionMode(false);
      globalThis.WebSocket = previousSocket;
    }
  });

  test("a restored private pane waits for membership and closes its live subscription when membership ends", async () => {
    const dm = channel("dm:restored", "direct");
    const everyone = channel("everyone", "public");
    const app = await openApp("public", false, {
      others: [{ channel: dm, unreadCount: 0, notificationsEnabled: false }],
      deferCatalog: true,
    });
    const detach = app.controller.attachChannelView(dm.id, false);
    spyOn(apiClient, "getChannels").mockResolvedValue([everyone]);
    await app.controller.refreshChannels();
    const restored = app.controller.getSnapshot(dm.id);
    expect(restored.privateChannelsLoaded).toBe(false);
    expect(restored.composerScope).toBeNull();
    expect(app.connected).not.toContain(dm.id);
    for (const id of [dm.id, "team:desk", "group:friends", "grp:friends"]) {
      expect(mountedChatChannelFallback(id, [everyone], false, false)).toBeNull();
      expect(mountedChatChannelFallback(id, [everyone], false, true)).toBe(everyone.id);
    }
    await app.controller.refreshChatState();
    const confirmed = app.controller.getSnapshot(dm.id);
    expect(confirmed.privateChannelsLoaded).toBe(true);
    expect(confirmed.composerScope).not.toBeNull();
    expect(mountedChatChannelFallback(dm.id, confirmed.channels, false, confirmed.privateChannelsLoaded)).toBeNull();
    expect(app.connected).toContain(dm.id);
    app.chatState.mockResolvedValue({ channels: [everyone], onlineCount: 1, channelStates: [], notifications: [] });
    await app.controller.refreshChatState();
    expect(app.closed).toContain(dm.id);
    expect(app.controller["ensureChannelState"](dm.id).wsConnection).toBeNull();
    detach();
  });

  test("a pending peer switch immediately retires alerts and unread previews while the old user is retained", async () => {
    const userB = { ...verifiedUser, id: "u-other", username: "ben" };
    const previousSocket = globalThis.WebSocket;
    installTestWebSocket();
    apiClient.setCookieSessionMode(true);
    apiClient.restoreCachedUser(ME);
    const held = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<string>();
    setCloudApiFetchTransport(async url => {
      started.resolve(new URL(url).pathname);
      return held.promise;
    });
    try {
      const teamA = channel("team:alpha", "team");
      const groupA = channel("group:alpha", "group");
      const app = await openApp("direct", true, {
        bindComposerToApiSession: true,
        others: [teamA, groupA].map(channel => ({ channel, unreadCount: 0, notificationsEnabled: false })),
      });
      const catalog = spyOn(apiClient, "getChannels").mockRejectedValue(new Error("Public list unavailable"));
      spyOn(apiClient, "getChatPresence").mockResolvedValue({ onlineCount: 1 });
      for (const id of [teamA.id, groupA.id, "talk"]) {
        expect(await app.controller.resolveRequiredChannelId(id)).toBe(id);
        expect(await app.controller.resolvePreferredChannelId(id)).toBe(id);
      }
      await expect(app.controller.resolveRequiredChannelId("unknown")).rejects.toThrow("Channels: #everyone, #team:alpha.");
      const mentions = spyOn(apiClient, "getChatMentionCandidates").mockResolvedValue([]);
      const messages = spyOn(apiClient, "getMessages").mockResolvedValue([]);
      const settings = spyOn(apiClient, "updateChatChannelState");
      mentions.mockClear();
      messages.mockClear();
      const { toastStore, banners, opened, staleBannerOnClick, focus } = await showPrivateAlerts(app);
      const staleToastClick = toastStore.getSnapshot()[0]!.options!.action!.onClick;
      app.controller["alerts"].backgroundDelayMs = 30_000;
      app.receive("channel", message("talk", "A queued secret"));
      expect(app.controller["alerts"]["waiting"].size).toBe(1);
      expect(app.shown()).toMatchObject({ chip: "✉ bo", total: 1, badge: "1", arriving: "✉ bo: A status secret" });

      const refresh = Promise.withResolvers<ChatChannel[]>();
      catalog.mockImplementationOnce(() => refresh.promise);
      const delayedError = app.controller.resolveRequiredChannelId("missing");
      app.chatState.mockClear();

      // The peer changes the cookie before session discovery can name the new reader.
      apiClient.waitForCookieIdentity();
      expect(apiClient.getCurrentUser()?.id).toBe(ME.id);
      expect(apiClient.getConfirmedDisplayUser()).toBeNull();
      expect(app.controller.getComposerScope()).toBeNull();
      expect(banners[0]!.closed).toBe(true);
      expect(banners[0]!.onclick).toBeNull();
      expect(toastStore.getSnapshot()).toEqual([]);
      expect(app.controller.statusPreview.get()).toBeNull();
      expect(app.controller["alerts"]["waiting"].size).toBe(0);
      expect(app.shown()).toEqual(NOTHING);

      const checking = app.controller.refreshExternalSession();
      expect(await started.promise).toBe("/auth/get-session");
      staleBannerOnClick?.call(banners[0] as never, new Event("click"));
      staleToastClick();
      expect(focus).not.toHaveBeenCalled();
      expect(opened).toEqual([]);
      expect(app.controller.listConversations()).toBeNull();
      const pending = app.controller.getSnapshot("talk");
      expect(pending.channels.map(entry => entry.id)).toEqual(["everyone"]);
      expect(pending.messages).toEqual([]);
      expect(pending.unreadPeople).toEqual({});
      expect(pending.channelStates).toEqual([]);

      const config = createDefaultConfig("/tmp/unused");
      config.pluginConfig["gloomberb-cloud"] = { [LAST_VISITED_CHAT_CHANNEL_KEY]: teamA.id };
      expect(getPreferredChatOpenChannelId(config, pending)).toBe("everyone");

      // The public refresh fails, leaving A's entire catalog in memory.
      refresh.reject(new Error("Public list unavailable"));
      await expect(delayedError).rejects.toThrow("Channels: #everyone. Reading and posting in chat needs a free Gloom sign-in");
      await expect(app.controller.resolveRequiredChannelId(teamA.id)).rejects.toThrow("Unknown chat channel. Channels: #everyone.");
      await expect(app.controller.resolveRequiredChannelId("unknown")).rejects.toThrow(
        'Unknown chat channel "#unknown". Channels: #everyone. Reading and posting in chat needs a free Gloom sign-in',
      );
      for (const id of [teamA.id, groupA.id, "talk"]) {
        await expect(app.controller.resolveRequiredChannelId(id)).rejects.toThrow("Unknown chat channel");
        expect(await app.controller.resolvePreferredChannelId(id)).toBe("everyone");
      }
      expect(await app.controller.resolveRequiredChannelId("EVERYONE")).toBe("everyone");
      const detach = app.controller.attachChannelView(teamA.id);
      await app.controller.refreshChannelMessages(teamA.id);
      await app.controller.refreshChatState();
      app.controller.setChannelNotificationsEnabled(teamA.id, true);
      expect(app.chatState).not.toHaveBeenCalled();
      expect(mentions).not.toHaveBeenCalled();
      expect(messages).not.toHaveBeenCalled();
      expect(settings).not.toHaveBeenCalled();
      expect(app.controller.getSnapshot(teamA.id).mentionCandidates).toBeUndefined();
      detach();
      catalog.mockResolvedValue([channel("everyone", "public")]);
      app.receive("channel", message("talk", "A late secret"));
      expect(app.shown()).toEqual(NOTHING);

      spyOn(apiClient, "getChatState").mockResolvedValue({
        channels: [channel("everyone", "public"), channel("dm-b", "direct"), channel("team:beta", "team")],
        onlineCount: 1,
        channelStates: [{ channelId: "dm-b", notificationsEnabled: true, lastReadMessageId: null, unreadCount: 0 }],
        notifications: [],
      });
      held.resolve(Response.json({ user: userB }));
      await checking;
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(userB.id);
      expect(app.controller.getSnapshot().user?.id).toBe(userB.id);
      for (const id of ["team:beta", "dm-b"]) {
        expect(await app.controller.resolveRequiredChannelId(id)).toBe(id);
        expect(await app.controller.resolvePreferredChannelId(id)).toBe(id);
      }
      await expect(app.controller.resolveRequiredChannelId("unknown")).rejects.toThrow("Channels: #everyone, #team:beta.");
      expect(await app.controller.resolvePreferredChannelId(teamA.id)).toBe("everyone");
      const confirmed = app.controller.getSnapshot();
      expect(confirmed.channelStates.map(state => state.channelId)).not.toContain(teamA.id);
      expect(getPreferredChatOpenChannelId(config, confirmed)).toBe("everyone");
      expect(app.shown().total).toBe(0);
      app.controller["alerts"].backgroundDelayMs = 0;
      const fresh = message("dm-b", "B fresh alert");
      app.controller["handleChatNotification"]({
        id: `n-${fresh.id}`, type: "channel", channelId: fresh.channelId, messageId: fresh.id,
        createdAt: fresh.createdAt, message: fresh,
      });
      await Bun.sleep(10);
      expect(toastStore.getSnapshot().map(toast => toast.body)).toEqual([expect.stringContaining("B fresh alert")]);
      expect(banners).toHaveLength(2);
      staleBannerOnClick?.call(banners[0] as never, new Event("click"));
      staleToastClick();
      expect(focus).not.toHaveBeenCalled();
      expect(opened).toEqual([]);
      expect(banners[1]!.options.body).toContain("B fresh alert");
      expect(app.shown().badge).toBe("1");
      banners[1]!.onclick?.call(banners[1] as never, new Event("click"));
      expect(opened).toEqual([["dm-b", fresh.id]]);
    } finally {
      held.resolve(Response.json(null));
      setCloudApiFetchTransport(null);
      apiClient.setSessionToken(null);
      apiClient.setCookieSessionMode(false);
      globalThis.WebSocket = previousSocket;
    }
  });

  test("clicking a background DM banner before switching A to B dismisses its paired toast so A's message cannot linger in B's workspace", async () => {
    const USER_B = { id: "u-other", username: "ben", emailVerified: true };
    const app = await openApp("direct", true);
    const toastStore = createToastStore();
    const opened: Array<[string, string]> = [];
    let appActive = false;
    const banners: Array<{
      title: string;
      options: { body?: string; tag?: string; silent?: boolean };
      onclick: ((this: Notification, ev: Event) => unknown) | null;
      onclose: ((this: Notification, ev: Event) => unknown) | null;
      closed: boolean;
      close(): void;
    }> = [];
    class FakeNotification {
      static permission: NotificationPermission = "granted";
      static requestPermission = async () => "granted" as NotificationPermission;
      onclick: ((this: Notification, ev: Event) => unknown) | null = null;
      onclose: ((this: Notification, ev: Event) => unknown) | null = null;
      closed = false;
      constructor(
        public readonly title: string,
        public readonly options: { body?: string; tag?: string; silent?: boolean },
      ) {
        banners.push(this);
      }
      close() {
        this.closed = true;
      }
    }
    const browserNotifs = createBrowserNotifications({
      getApi: () => FakeNotification as never,
      getStorage: () => ({
        getItem: () => "1",
        setItem: () => {},
        removeItem: () => {},
      }),
      isActive: () => appActive,
      focus: () => {},
    });
    const notifier = createAppNotifier({
      isAppActive: () => appActive,
      renderToast: (notification) => {
        const id = toastStore.info(notification.body, {
          title: notification.title,
          duration: 0,
          action: notification.action,
        });
        return () => {
          if (id != null) toastStore.dismiss(id);
        };
      },
      desktop: null,
      notifyInBackground: browserNotifs.notify,
    });
    app.controller.setNotifier(notifier.notify, (channelId, messageId) => {
      opened.push([channelId, messageId]);
    });

    app.controller.setAppActive(false);
    app.controller["alerts"].backgroundDelayMs = 0;
    app.receive("channel", message("talk", "A private click-before-switch secret"));
    await Bun.sleep(10);
    expect(banners).toHaveLength(1);
    expect(toastStore.getSnapshot()).toHaveLength(1);
    expect(toastStore.getSnapshot()[0]?.body).toContain("A private click-before-switch secret");

    // Clicking the browser banner while still on A closes the banner AND dismisses the paired in-app toast.
    banners[0]!.onclick?.call(banners[0] as never, new Event("click"));
    expect(banners[0]?.closed).toBe(true);
    expect(toastStore.getSnapshot()).toEqual([]);
    expect(opened).toHaveLength(1);
    expect(opened[0]?.[0]).toBe("talk");

    // Clicking the paired toast action while still on A also closes its browser banner and dismisses the toast.
    app.receive("channel", message("talk", "A second background secret"));
    await Bun.sleep(10);
    expect(banners).toHaveLength(2);
    expect(banners[1]?.closed).toBe(false);
    expect(toastStore.getSnapshot()).toHaveLength(1);
    toastStore.getSnapshot()[0]!.options?.action?.onClick();
    expect(banners[1]?.closed).toBe(true);
    expect(toastStore.getSnapshot()).toEqual([]);
    expect(opened).toHaveLength(2);

    // Switching A -> B immediately afterward leaves zero A toasts or banners in B's workspace.
    spyOn(apiClient, "getSession").mockResolvedValue(USER_B as never);
    spyOn(apiClient, "getChatState").mockResolvedValue({
      channels: [channel("everyone", "public"), channel("dm-b", "direct")],
      onlineCount: 1,
      channelStates: [{
        channelId: "dm-b",
        notificationsEnabled: true,
        lastReadMessageId: null,
        unreadCount: 0,
      }],
      notifications: [],
    });

    appActive = true;
    await app.controller.refreshSession();
    app.controller.setAppActive(true);
    expect(app.controller.getSnapshot().user?.id).toBe(USER_B.id);
    expect(toastStore.getSnapshot()).toEqual([]);
    expect(banners.every((b) => b.closed)).toBe(true);
  });

  test("markAllChannelsRead deferred fetch from A cannot mark B's unread shared channel read after A-to-B switch", async () => {
    const USER_B = { id: "u-other", username: "ben", emailVerified: true };
    const app = await openApp("public", false);
    // Shared channel #everyone is unread for A with no loaded messages on this device.
    const sharedState = app.controller["ensureChannelState"]("everyone");
    sharedState.messages = [];
    sharedState.unreadCount = 1;
    sharedState.lastViewedMessageId = null;

    const deferredFetchA = Promise.withResolvers<ChatMessage[]>();
    const fetchStarted = Promise.withResolvers<void>();
    spyOn(apiClient, "getMessages").mockImplementation((channelId) => {
      if (channelId === "everyone") {
        fetchStarted.resolve();
        return deferredFetchA.promise;
      }
      return Promise.resolve([]);
    });
    const updateStateSpy = spyOn(apiClient, "updateChatChannelState").mockResolvedValue({
      channelId: "everyone",
      notificationsEnabled: false,
      lastReadMessageId: "m-b",
      unreadCount: 0,
    });

    // A initiates Mark All Read while #everyone has no loaded transcript.
    app.controller.markAllChannelsRead();
    await fetchStarted.promise;

    // Before A's fetch settles, the session switches verified A -> verified B, and B receives an unread message on #everyone.
    const msgForB = message("everyone", "hello B in everyone", { id: "m-for-b" });
    spyOn(apiClient, "getSession").mockResolvedValue(USER_B as never);
    spyOn(apiClient, "getChatState").mockResolvedValue({
      channels: [channel("everyone", "public")],
      onlineCount: 1,
      channelStates: [{
        channelId: "everyone",
        notificationsEnabled: false,
        lastReadMessageId: null,
        unreadCount: 1,
      }],
      notifications: [],
    });

    await app.controller.refreshSession();
    expect(app.controller.getSnapshot().user?.id).toBe(USER_B.id);
    app.controller["mergeMessages"]("everyone", [msgForB], { countUnread: false });
    expect(app.controller.getSnapshot("everyone").channelStates.find((s) => s.channelId === "everyone")?.unreadCount).toBe(1);

    // Now A's deferred fetch settles; B's shared channel must remain unread and no server read update may fire.
    deferredFetchA.resolve([message("everyone", "old A message", { id: "m-for-a" })]);
    await Bun.sleep(10);

    const stateAfter = app.controller.getSnapshot("everyone").channelStates.find((s) => s.channelId === "everyone");
    expect(stateAfter?.unreadCount).toBe(1);
    expect(stateAfter?.lastReadMessageId).toBeNull();
    expect(updateStateSpy).not.toHaveBeenCalled();
  });
});
