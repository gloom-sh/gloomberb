import { describe, expect, test } from "bun:test";
import { REMOTE_OPERATIONS } from "../../../../remote/schema";
import { namesSecret } from "../../../../remote/secrets";
import { createRemoteUiRegistry } from "../../../../remote/semantic-tree";
import type { PluginPersistence } from "../../../../types/plugin";
import { TERMINAL_RELAY_FEATURE } from "../../../../api-client/socket";
import { TerminalRelayClient, type TerminalDeviceIdentity, type TerminalRelaySocket } from "./client";
import type { TerminalRelayEngine } from "./engine";
import { TerminalRelayGrants } from "./grants";
import { clearRelayActivity, getRelayActivity, recordRelayActivity } from "./indicator";
import { FieldEdits, operationPolicy, patchPolicy, planUiCall, UiCallRefusal } from "./policy";
import { KEY_GRACE_MS } from "../../../../utils/keyboard";
import { APPROVAL_KEYS, CONFIRMATION_KEYS, relayPromptKeyAnswer } from "./prompt-keys";
import { REDACTED, redactRelayResult } from "./redact";

const field = (id: string, label: string, fieldId: string, value: string) => ({
  id,
  role: "form-field",
  label,
  actions: ["setValue"],
  metadata: { scope: "form", fieldId, fieldType: "text", value, summary: value },
});

const textField = (id: string, label: string, value: string, placeholder?: string) => ({
  id,
  role: "text-field",
  label,
  actions: ["setValue"],
  metadata: { value, placeholder, type: "text" },
});

describe("fields named for a credential", () => {
  test("are withheld whatever they are typed as, by id, label or placeholder", () => {
    const tree = redactRelayResult([
      field("ui:1", "Key", "apiKey", "sk-live-1234"),
      field("ui:2", "Code", "otp", "551204"),
      textField("ui:3", "Trading PIN", "4821"),
      textField("ui:4", "Wallet", "abandon ability able", "Seed phrase"),
      field("ui:5", "Ticker", "symbol", "AAPL"),
      textField("ui:6", "Pinned symbols", "NVDA, AMD", "Search"),
    ]) as Array<{ label: string; metadata: Record<string, unknown> }>;
    const values = tree.map((node) => [node.label, node.metadata.value, node.metadata.summary ?? null]);
    expect(values).toEqual([
      ["Key", REDACTED, REDACTED],
      ["Code", REDACTED, REDACTED],
      ["Trading PIN", REDACTED, null],
      ["Wallet", REDACTED, null],
      ["Ticker", "AAPL", "AAPL"],
      ["Pinned symbols", "NVDA, AMD", null],
    ]);
  });

  test("are withheld from the open form, read from its node or from app://form", () => {
    const fields = [
      { id: "bearer", label: "Access", type: "text", required: true, visible: true, value: "eyJhbGciOi" },
      { id: "account", label: "Account", type: "text", required: true, visible: true, value: "U1234567" },
    ];
    const form = { kind: "form", title: "Connect", fields, error: null, pending: false, submitLabel: "Connect" };
    const read = redactRelayResult({
      tree: [{ id: "ui:9", role: "form", label: "Connect", actions: ["submit"], metadata: { scope: "form", ...form } }],
      resource: { open: true, nodeId: "ui:9", actions: ["submit"], ...form },
    });
    for (const shown of [read.tree[0]!.metadata.fields, read.resource.fields]) {
      expect(shown.map((entry: { value: unknown }) => entry.value)).toEqual([REDACTED, "U1234567"]);
    }
  });

  test("a bare input or textarea is a field too, named by its label or placeholder", () => {
    const tree = redactRelayResult([
      { id: "ui:1", role: "input", label: "API key", actions: ["setValue"], metadata: { value: "sk-live-1234", placeholder: "API key" } },
      { id: "ui:2", role: "textarea", label: "Notes", actions: ["setValue"], metadata: { value: "call back", placeholder: "Seed phrase" } },
      { id: "ui:3", role: "input", label: "Search", actions: ["setValue"], metadata: { value: "NVDA", placeholder: "Search" } },
    ]) as Array<{ metadata: Record<string, unknown> }>;
    expect(tree.map((node) => node.metadata.value)).toEqual([REDACTED, REDACTED, "NVDA"]);
  });

  test("what was typed into one is withheld from every other node of the same answer", () => {
    const read = redactRelayResult({
      tree: [
        field("ui:1", "Key", "apiKey", "sk-live-4f9Qx2"),
        field("ui:2", "Code", "otp", "5512"),
        // Controls under the fields that list the text again without their names.
        { id: "ui:3", role: "input", label: "Paste it here", actions: ["setValue"], metadata: { value: "sk-live-4f9Qx2" } },
        textField("ui:4", "Code", "5512"),
        { id: "ui:5", role: "text", label: "Copied sk-live-4f9Qx2 to the field" },
        // Short text is withheld only as a field's whole value, not inside other text.
        { id: "ui:6", role: "text", label: "Quantity 5512" },
      ],
    });
    expect(read.tree.map((node: { label: string; metadata?: Record<string, unknown> }) => node.metadata?.value ?? node.label)).toEqual([
      REDACTED,
      REDACTED,
      REDACTED,
      REDACTED,
      `Copied ${REDACTED} to the field`,
      "Quantity 5512",
    ]);
  });

  test("a list of fields that is not a form keeps its values", () => {
    const columns = { fields: [{ id: "token", label: "Token", value: "ETH" }] };
    expect(redactRelayResult(columns)).toEqual(columns);
  });
});

describe("credential names", () => {
  test("short words count only on their own, as a key or a field's name", () => {
    expect(redactRelayResult({
      pin: "1234",
      otp_code: "551204",
      jwt: "eyJhbGciOi",
      bearer: "abc123",
      mnemonic: "abandon ability able",
      "seed phrase": "abandon ability able",
      pinned: ["AAPL"],
      pinTicker: "AAPL",
      spinner: "dots",
      seedSymbols: ["SPY"],
      footprint: "large",
    })).toEqual({
      pin: REDACTED,
      otp_code: REDACTED,
      jwt: REDACTED,
      bearer: REDACTED,
      mnemonic: REDACTED,
      "seed phrase": REDACTED,
      pinned: ["AAPL"],
      pinTicker: "AAPL",
      spinner: "dots",
      seedSymbols: ["SPY"],
      footprint: "large",
    });
    expect(["PIN", "Enter your OTP", "JWT", "Bearer token", "Recovery mnemonic", "wallet-seed"].every((name) => namesSecret(name))).toBe(true);
    expect(["pinned", "Spinner", "pinTicker", "seedSymbols", "Seeded", "otpEnabled"].some((name) => namesSecret(name))).toBe(false);
  });
});

// A remote assistant reads untrusted text and can be steered by it, so what it
// may do unasked is one table, and an operation without a row asks.
describe("the relay's policy table", () => {
  test("every remote operation has a reviewed row, and none that writes the person's data or reaches outside the app runs unasked", () => {
    for (const operation of REMOTE_OPERATIONS) {
      const { policy, reason } = operationPolicy(operation.id);
      expect([operation.id, reason]).not.toEqual([operation.id, "Not reviewed for remote control yet."]);
      if (operation.requiresConfirmation || operation.sideEffectLevel.startsWith("external")) {
        expect([operation.id, policy]).toEqual([operation.id, "confirm"]);
      }
    }
    for (const id of ["capability.invoke", "layout.delete", "watchlist.add", "watchlist.remove", "an.unknown.operation"]) {
      expect([id, operationPolicy(id).policy]).toEqual([id, "confirm"]);
    }
    expect(patchPolicy("app://config").policy).toBe("confirm");
    expect(operationPolicy("ui.invoke").policy).toBe("local-ui");
    expect(operationPolicy("commandBar.activateResult").policy).toBe("navigation");
    expect(operationPolicy("pane.setSetting").policy).toBe("pane-setting");
  });

  test("pane.setSetting allows pane-scoped fields silently and requires confirmation for plugin-storage fields", async () => {
    let storageMode: "pane" | "plugin" = "plugin";
    const read = async (resource: string) => {
      if (resource === "app://pane-settings/news-1") {
        return {
          paneId: "news-1",
          settings: { refreshSec: 30, apiKey: "" },
          fields: [
            { key: "refreshSec", label: "Refresh Interval", type: "number", storage: "pane" },
            { key: "apiKey", label: "Feed API Key", type: "string", storage: storageMode, masked: true },
            { key: "endpoint", label: "Feed Endpoint", type: "string", storage: "plugin" },
          ],
        };
      }
      if (resource === "app://pane-settings/plain-1") {
        throw new Error('Pane "plain-1" does not expose settings.');
      }
      throw new Error("unexpected read failure");
    };

    const panePlan = await planUiCall("pane.setSetting", { paneId: "news-1", key: "refreshSec", value: 60 }, { read, promptOpen: false });
    expect(panePlan?.confirm).toBeNull();
    expect(await panePlan?.recheck(false)).toBeNull();

    // A pane without settings metadata only writes layout settings.
    const plainPlan = await planUiCall("pane.setSetting", { paneId: "plain-1", key: "compact", value: true }, { read, promptOpen: false });
    expect(plainPlan?.confirm).toBeNull();

    // Plugin-storage settings confirm each time and mask secret values.
    const secretPlan = await planUiCall("pane.setSetting", { paneId: "news-1", key: "apiKey", value: "sk-secret-123" }, { read, promptOpen: false });
    expect(secretPlan?.confirm).toEqual({
      title: 'Change plugin setting "Feed API Key"',
      lines: [
        { label: "Pane", value: "news-1" },
        { label: "Setting", value: "apiKey" },
        { label: "Value", value: "hidden" },
      ],
    });
    expect(await secretPlan?.recheck(false)).toBeNull();
    storageMode = "pane";
    expect(await secretPlan?.recheck(false)).toContain("changed while the person decided");

    const endpointPlan = await planUiCall("pane.setSetting", { paneId: "news-1", key: "endpoint", value: "https://feed.example.com" }, { read, promptOpen: false });
    expect(endpointPlan?.confirm?.lines).toContainEqual({ label: "Value", value: "https://feed.example.com" });

    // Unexpected settings read errors fail closed by requiring confirmation.
    const unknownPlan = await planUiCall("pane.setSetting", { paneId: "broken-1", key: "token", value: "abc" }, { read, promptOpen: false });
    expect(unknownPlan?.confirm).not.toBeNull();
    expect(unknownPlan?.confirm?.lines).toContainEqual({ label: "Value", value: "hidden" });
  });

  // A tab kept mounted behind the one shown leaves the tree, so a call on its
  // controls could not be described to the person who confirms it.
  test("a control in a tab behind the one shown is refused as one that does not exist, and runs nothing", async () => {
    const registry = createRemoteUiRegistry();
    const ran: string[] = [];
    const run = (name: string) => () => {
      ran.push(name);
    };
    registry.register("ui:refresh", { role: "button", label: "Refresh", paneId: "p1", actions: { press: run("refresh") } });
    registry.register("ui:menu", {
      role: "menu",
      label: "Actions",
      paneId: "p1",
      hidden: true,
      actions: { select: run("menu") },
      metadata: { items: [{ id: "sell", label: "Sell all" }] },
    });
    registry.register("ui:order", { role: "button", label: "Place order", paneId: "p1", hidden: true, actions: { press: run("order") } });
    registry.register("ui:quantity", {
      role: "text-field",
      label: "Quantity",
      paneId: "p1",
      hidden: true,
      actions: { setValue: run("quantity") },
      metadata: { value: "" },
    });
    const read = async (resource: string) => (resource === "ui://tree"
      ? registry.snapshot()
      : registry.detail(decodeURIComponent(resource.slice("ui://node/".length))));
    const edits = new FieldEdits();
    const refusal = async (operation: string, input: Record<string, unknown>) => {
      try {
        await planUiCall(operation, input, { read, promptOpen: false, edits });
        return "planned";
      } catch (error) {
        return error instanceof UiCallRefusal ? `${error.code}: ${error.message}` : String(error);
      }
    };

    for (const input of [
      { nodeId: "ui:menu", action: "select", input: { id: "sell" } },
      { nodeId: "ui:order", action: "press" },
      { nodeId: "ui:quantity", action: "setValue", input: "1000" },
      { nodeId: "ui:missing", action: "scroll" },
    ]) {
      expect([input.nodeId, await refusal("ui.invoke", input)]).toEqual([input.nodeId, "invalid_input: That control is not on screen."]);
    }
    expect(await refusal("ui.invokeMatching", { role: "button", label: "Place order" })).toBe("invalid_input: No control on screen matches.");
    // A field it could not see is not one a later press lists as set.
    expect(edits.entries()).toEqual([]);
    // The app answers a hidden node as one it never had, so an id cannot be told apart by trying it.
    const failure = (nodeId: string, action: string) => registry.invoke(nodeId, action).then(() => "ran", (error: Error) => error.message);
    expect(await failure("ui:order", "press")).toBe('No UI node "ui:order" is on screen.');
    expect(await failure("ui:menu", "scroll")).toBe('No UI node "ui:menu" is on screen.');
    expect(await failure("ui:missing", "scroll")).toBe('No UI node "ui:missing" is on screen.');
    expect(ran).toEqual([]);

    const shown = await planUiCall("ui.invoke", { nodeId: "ui:refresh", action: "press" }, { read, promptOpen: false, edits });
    expect(shown?.confirm?.title).toBe('Press "Refresh" (button)');
    // Pressed once its tab is put away while the person decides, it does not run.
    registry.register("ui:refresh", { role: "button", label: "Refresh", paneId: "p1", hidden: true, actions: { press: run("refresh") } });
    expect(await shown?.recheck(false)).toContain("changed while the person decided");
  });
});

describe("relay prompt keys", () => {
  const key = (name: string, extra: Record<string, boolean> = {}) => ({ name, ...extra });
  const ready = KEY_GRACE_MS;

  test("only y allows a call; a and s act only in the approval prompt", () => {
    expect(relayPromptKeyAnswer(CONFIRMATION_KEYS, key("y"), ready)).toBe("allow");
    expect(relayPromptKeyAnswer(CONFIRMATION_KEYS, key("a"), ready)).toBeNull();
    expect(relayPromptKeyAnswer(CONFIRMATION_KEYS, key("s"), ready)).toBeNull();
    expect(relayPromptKeyAnswer(APPROVAL_KEYS, key("a"), ready)).toBe("always");
    expect(relayPromptKeyAnswer(APPROVAL_KEYS, key("s"), ready)).toBe("session");
    expect(relayPromptKeyAnswer(APPROVAL_KEYS, key("y"), ready)).toBeNull();
    // With a modifier it is a shortcut, not an answer.
    expect(relayPromptKeyAnswer(CONFIRMATION_KEYS, key("y", { ctrl: true }), ready)).toBeNull();
    expect(relayPromptKeyAnswer(APPROVAL_KEYS, key("a", { shift: true }), ready)).toBeNull();
  });

  test("no key typed before the grace period ends answers yes; Esc, n and d deny at once", () => {
    for (const [keys, name] of [[CONFIRMATION_KEYS, "y"], [APPROVAL_KEYS, "a"], [APPROVAL_KEYS, "s"]] as const) {
      expect(relayPromptKeyAnswer(keys, key(name), 0)).toBeNull();
      expect(relayPromptKeyAnswer(keys, key(name), KEY_GRACE_MS - 1)).toBeNull();
      expect(relayPromptKeyAnswer(keys, key(name), 50, 0)).not.toBeNull();
    }
    for (const name of ["escape", "n", "d"]) {
      expect(relayPromptKeyAnswer(CONFIRMATION_KEYS, key(name), 0)).toBe("deny");
      expect(relayPromptKeyAnswer(APPROVAL_KEYS, key(name), 0)).toBe("deny");
    }
  });
});

function memoryPersistence(): PluginPersistence {
  const state = new Map<string, { value: unknown; schemaVersion: number }>();
  return {
    getState: <T,>(key: string, options?: { schemaVersion?: number }) => {
      const entry = state.get(key);
      if (!entry) return null;
      if (options?.schemaVersion !== undefined && entry.schemaVersion !== options.schemaVersion) return null;
      return entry.value as T;
    },
    setState: (key, value, options) => {
      state.set(key, { value, schemaVersion: options?.schemaVersion ?? 1 });
    },
    deleteState: (key) => {
      state.delete(key);
    },
    getResource: () => null,
    setResource: (() => null) as unknown as PluginPersistence["setResource"],
    deleteResource: () => {},
  };
}

describe("terminal relay account scoping", () => {
  test("scopes grants and device ids per account and clears session grants and activity on switch", () => {
    const persistence = memoryPersistence();
    const grants = new TerminalRelayGrants();
    grants.attach(persistence, "acct-a");

    const deviceA = grants.deviceId();
    expect(deviceA).toMatch(/^[a-f0-9]{32}$/);
    grants.decide("client-always", "Assistant Always", "always", 100);
    grants.decide("client-session", "Assistant Session", "session", 200);
    grants.decide("client-deny", "Assistant Deny", "deny", 300);
    recordRelayActivity({ type: "acted", caller: { id: "client-always", name: "Assistant Always" }, tool: "snapshot", at: 400 });
    expect(getRelayActivity()?.clientId).toBe("client-always");

    // Sign out clears active grants, session grants, device id, and activity.
    grants.setAccount(null);
    clearRelayActivity();
    expect(grants.decision("client-always")).toBeNull();
    expect(grants.decision("client-session")).toBeNull();
    expect(grants.decision("client-deny")).toBeNull();
    expect(grants.list()).toEqual([]);
    expect(grants.deviceId()).toBeNull();
    expect(getRelayActivity()).toBeNull();

    // Account B sees none of A's grants and gets a separate device id.
    grants.setAccount("acct-b");
    expect(grants.decision("client-always")).toBeNull();
    expect(grants.decision("client-session")).toBeNull();
    expect(grants.decision("client-deny")).toBeNull();
    expect(grants.list()).toEqual([]);
    const deviceB = grants.deviceId();
    expect(deviceB).toMatch(/^[a-f0-9]{32}$/);
    expect(deviceB).not.toBe(deviceA);

    // Account A signing back in restores its persisted always/deny grants and device id, not its old session grant.
    grants.setAccount("acct-a");
    expect(grants.deviceId()).toBe(deviceA);
    expect(grants.decision("client-always")).toBe("always");
    expect(grants.decision("client-deny")).toBe("deny");
    expect(grants.decision("client-session")).toBeNull();

    // Direct A -> B switch clears A's session grant and switches to B immediately.
    grants.decide("client-temp", "Temp", "session", 500);
    expect(grants.decision("client-temp")).toBe("session");
    grants.setAccount("acct-b");
    expect(grants.decision("client-temp")).toBeNull();
    expect(grants.deviceId()).toBe(deviceB);
    grants.detach();
  });

  test("relay client sends terminal.bye and re-announces when the device id changes or workspace blocks", () => {
    const sent: Array<Record<string, unknown>> = [];
    let disconnected = 0;
    let connected = 0;
    const socket: TerminalRelaySocket = {
      subscribeConnection: () => () => {},
      subscribeCloudEvent: () => () => {},
      sendFrame: (frame) => {
        sent.push(frame);
        return true;
      },
      serverOffers: (feature) => feature === TERMINAL_RELAY_FEATURE,
    };
    const engine = {
      connected: () => { connected += 1; },
      disconnected: () => { disconnected += 1; },
      receive: () => {},
    } as unknown as TerminalRelayEngine;

    let currentDevice: TerminalDeviceIdentity | null = { id: "a".repeat(32), kind: "desktop", name: "Mac", appVersion: "1.0.0" };
    const client = new TerminalRelayClient(socket, engine, () => currentDevice);
    const stop = client.start();
    expect(sent.map((frame) => frame.type)).toEqual(["terminal.hello"]);
    expect((sent[0]!.device as { id: string }).id).toBe("a".repeat(32));

    // Direct switch from account A's device to account B's device tears down A first, then announces B.
    currentDevice = { id: "b".repeat(32), kind: "desktop", name: "Mac", appVersion: "1.0.0" };
    client.refresh();
    expect(sent.map((frame) => frame.type)).toEqual(["terminal.hello", "terminal.bye", "terminal.hello"]);
    expect((sent[2]!.device as { id: string }).id).toBe("b".repeat(32));
    expect(disconnected).toBe(1);
    expect(connected).toBe(2);

    // Blocking workspace / signing out clears the device and sends terminal.bye.
    currentDevice = null;
    client.refresh();
    expect(sent.map((frame) => frame.type)).toEqual(["terminal.hello", "terminal.bye", "terminal.hello", "terminal.bye"]);
    expect(disconnected).toBe(2);
    stop();
  });
});
