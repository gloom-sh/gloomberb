import { describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act, createElement, StrictMode, useEffect, useState } from "react";
import { apiClient, type AuthUser, type UsageCountsPayload } from "../api-client";
import { applyCloudSwitch, GLOOM_CLOUD_PLUGIN_ID } from "../api-client/cloud-switch";
import { ApiRequestError, parseApiErrorCode } from "../api-client/errors";
import { ANONYMOUS_ID_STORAGE_KEY, createAuthDialogActivity, initializeDesktopResearchActivity } from "../api-client/research-activity";
import { JsonPersistence } from "../data/json-persistence";
import { JsonTickerRepository } from "../data/json-ticker-repository";
import { createTestDataProvider } from "../test-support/data-provider";
import { getCurrentPluginTarget, setCurrentPluginTarget } from "../plugins/current-target";
import { OnboardingWizard } from "../components/onboarding/onboarding-wizard";
import { deleteAccountConfirmingSession } from "../plugins/builtin/cloud/account-management/delete-account";
import { registerCloudAuthCommands } from "../plugins/builtin/cloud/auth-commands";
import { CompanyPickerHost } from "../plugins/builtin/cloud/company-picker";
import { getSharedRegistry, PluginRegistry, setSharedRegistryForTests } from "../plugins/registry";
import { useShortcut } from "../react/input";
import { createOpenTuiTestHarness, settleFrame, TestDialogProvider } from "../renderers/opentui/test-utils";
import { type AppAction, AppContext, appReducer, createInitialState } from "../state/app/context";
import { SignInGate } from "../components/sign-in-gate";
import { flushUsageCounts, installUsageCounter, runAutomated, usageCountsEnabled } from "../telemetry/usage-counts";
import { allowTelemetryInTests } from "../test-support/telemetry-guard";
import type { CommandDef, GloomPluginContext } from "../types/plugin";
import { Text } from "../ui";
import { useDialog } from "../ui/dialog";
import { createDefaultConfig } from "../types/config";
import { VERSION } from "../version";
import { AuthDialogHost, isAuthDialogOpen, offersBrowserSignIn, requestAuthDialog, requestEmailConfirmation } from "./auth-dialog";
import { DeviceSignInDialogHost, requestDeviceSignInDialog } from "./device-signin-dialog";
import { CloudVerificationPanel } from "./verification-panel";
import { HeardFromQuestionHost } from "./heard-from-question";
import { heardFromDueAccount, markHeardFromDue, runHeardFromQuestion, takeHeardFromDue } from "./heard-from";
import { accountSession, registerAccountSession } from "./session";
import {
  advanceAccountField,
  classifyAccountError,
  deriveUsernameFromEmail,
  isUsernameConflictError,
} from "./auth-model";
import { useEmailAuthAttempt } from "./email-auth-attempt";
import { setCloudApiFetchTransport } from "../api-client/request";

/** Past the minute after which a confirmation link that went out in another test can be asked for again. */
function pastResendCooldown() {
  const now = Date.now;
  return spyOn(Date, "now").mockImplementation(() => now() + 120_000);
}

describe("deriveUsernameFromEmail", () => {
  test("builds a server-legal username from the email local part", () => {
    expect(deriveUsernameFromEmail("First.Last@example.com")).toBe("first_last");
    expect(deriveUsernameFromEmail("9lives@example.com")).toBe("u9lives");
    expect(deriveUsernameFromEmail("a@example.com")).toBe("a00");
    expect(deriveUsernameFromEmail("--weird--name--@example.com")).toBe("weird_name");
  });

  test("stays within the 30 character limit, with and without a retry suffix", () => {
    const long = `${"abcdefghij".repeat(4)}@example.com`;
    expect(deriveUsernameFromEmail(long)).toHaveLength(30);

    const retried = deriveUsernameFromEmail(long, 1);
    expect(retried.length).toBeLessThanOrEqual(30);
    expect(retried).not.toBe(deriveUsernameFromEmail(long));
  });
});

describe("isUsernameConflictError", () => {
  test("only matches username collisions, so a duplicate email never re-posts a sign-up", () => {
    expect(isUsernameConflictError(new Error("Username is already taken"))).toBe(true);
    expect(isUsernameConflictError(new Error("User already exists USER_ALREADY_EXISTS"))).toBe(false);
    expect(isUsernameConflictError(new Error("fetch failed"))).toBe(false);
  });
});

describe("classifyAccountError", () => {
  test("routes a duplicate email to the login form instead of a pointless retry", () => {
    const result = classifyAccountError(new Error("User already exists USER_ALREADY_EXISTS"), "signup");
    expect(result.kind).toBe("switch-to-login");
  });

  test("keeps every other failure retryable and surfaces the server message", () => {
    expect(classifyAccountError(new Error("fetch failed"), "signup")).toEqual({
      message: "fetch failed",
      kind: "retry",
    });
    expect(classifyAccountError(new Error("Invalid email or password"), "login").kind).toBe("retry");
    expect(classifyAccountError({}, "login").message).toBe("Could not sign you in.");
  });
});

describe("advanceAccountField", () => {
  test("blocks the network call until both fields validate", () => {
    expect(advanceAccountField({ mode: "signup", email: "nope", password: "", fieldIdx: 0 }).action)
      .toBe("invalid");
    expect(advanceAccountField({ mode: "signup", email: "a@b.co", password: "", fieldIdx: 0 }))
      .toEqual({ action: "next-field", fieldIdx: 1 });
    expect(advanceAccountField({ mode: "signup", email: "a@b.co", password: "short", fieldIdx: 1 }).action)
      .toBe("invalid");
    expect(advanceAccountField({ mode: "signup", email: "a@b.co", password: "longenough", fieldIdx: 1 }).action)
      .toBe("submit");
  });

  test("does not impose the sign-up length rule on existing passwords", () => {
    expect(advanceAccountField({ mode: "login", email: "a@b.co", password: "short", fieldIdx: 1 }).action)
      .toBe("submit");
  });
});

describe("email auth dialog activity", () => {
  allowTelemetryInTests();
  const tui = createOpenTuiTestHarness();

  async function withWebVisitor(check: () => void | Promise<void>) {
    const previousTarget = getCurrentPluginTarget();
    const seedVisitor = (id: string | null) => initializeDesktopResearchActivity({
      getItem: (key) => key === ANONYMOUS_ID_STORAGE_KEY ? id : null,
      setItem: () => {},
    });
    setCurrentPluginTarget("web");
    seedVisitor("f581f668-6689-4910-9e97-2f188e67c04b");
    try {
      await check();
    } finally {
      seedVisitor(null);
      setCurrentPluginTarget(previousTarget);
    }
  }

  test("the dialog opens, submits and can reopen when telemetry cannot mint IDs", async () => {
    await withWebVisitor(async () => {
      const { setup, root } = await tui.createRoot();
      await act(async () => { root.render(createElement(AuthDialogHost)); });
      const signup = spyOn(apiClient, "signUp").mockRejectedValue(new ApiRequestError("Fixture refusal", 400));
      const activity = spyOn(apiClient, "recordResearchActivity").mockResolvedValue(undefined);
      const original = Object.getOwnPropertyDescriptor(crypto, "randomUUID");
      const restoreRandomUUID = () => {
        if (original) Object.defineProperty(crypto, "randomUUID", original);
        else Reflect.deleteProperty(crypto, "randomUUID");
      };
      const open = async () => {
        await act(async () => { expect(requestAuthDialog({ mode: "signup", placement: "command-bar" })).toBe(true); });
        await tui.waitForFrameToContain("Create Account");
      };
      const submit = async () => {
        await act(async () => { await setup.mockInput.typeText("fixture@example.invalid"); });
        await tui.emitKeypress({ name: "tab" });
        await act(async () => { await setup.mockInput.typeText("fixture-password"); });
        await tui.clickFrameText("Create Account");
        await tui.waitForFrameToContain("Fixture refusal");
      };
      const close = async () => {
        await tui.emitKeypress({ name: "escape" });
        expect(isAuthDialogOpen()).toBe(false);
      };
      const failRandomUUID = () => Object.defineProperty(crypto, "randomUUID", {
        configurable: true, value: () => { throw new Error("UUID unavailable"); },
      });
      try {
        Object.defineProperty(crypto, "randomUUID", { configurable: true, value: undefined });
        await open();
        await submit();
        await close();

        restoreRandomUUID();
        await open();
        failRandomUUID();
        await submit();
        await close();
        expect(signup).toHaveBeenCalledTimes(2);

        restoreRandomUUID();
        await open();
        failRandomUUID();
        await close();
        expect(activity.mock.calls.map(([payload]) => payload.event)).toEqual([
          "auth_dialog_opened", "auth_dialog_opened",
        ]);
      } finally {
        restoreRandomUUID();
        activity.mockRestore();
        signup.mockRestore();
        await tui.destroy();
      }
    });
  });

  test("refusal telemetry sends only known codes or an HTTP status", async () => {
    await withWebVisitor(() => {
      const activity = spyOn(apiClient, "recordResearchActivity").mockResolvedValue(undefined);
      try {
        const record = createAuthDialogActivity("command-bar")!;
        const errorBody = JSON.stringify({ error: "PRIVATE_MESSAGE_TEXT" });
        record("auth_dialog_refused", "signup", new ApiRequestError("Fixture refusal", 422, undefined, parseApiErrorCode(errorBody)));
        record("auth_dialog_refused", "login", new ApiRequestError("Fixture refusal", 401, undefined, undefined, { code: "INVALID_EMAIL_OR_PASSWORD" }));
        expect(activity.mock.calls.map(([payload]) => payload.errorCode)).toEqual(["HTTP_422", "INVALID_EMAIL_OR_PASSWORD"]);
        expect(JSON.stringify(activity.mock.calls)).not.toContain("PRIVATE_MESSAGE_TEXT");
      } finally {
        activity.mockRestore();
      }
    });
  });
});

describe("the signup question after account dialogs", () => {
  const tui = createOpenTuiTestHarness();
  const verified: AuthUser = {
    id: "signup-question", email: "fixture@example.invalid", emailVerified: true, username: "fixture",
    name: "Fixture", image: null, plan: "free", createdAt: "", updatedAt: "",
  };

  function installAccountSession() {
    const previous = accountSession;
    const adoptSession = mock(() => {});
    const refreshSession = mock(async () => {});
    registerAccountSession({
      adoptSession,
      applyExternalSession: () => {},
      refreshSession,
      refreshExternalSession: async () => {},
    });
    return {
      adoptSession,
      refreshSession,
      restore: () => registerAccountSession(previous),
    };
  }

  test("an established session can be reported after the email form unmounts", async () => {
    const response = Promise.withResolvers<AuthUser>();
    const established = Promise.withResolvers<AuthUser>();
    const session = installAccountSession();
    const signup = spyOn(apiClient, "signUp").mockReturnValue(response.promise);
    const user = spyOn(apiClient, "getCurrentUser").mockReturnValue(null);
    const token = spyOn(apiClient, "getSessionToken").mockReturnValue(null);
    const mounted = Promise.withResolvers<() => void>();
    const onSessionEstablished = mock((next: AuthUser) => { established.resolve(next); });
    const onSignedIn = mock(() => {});
    function EmailAttempt() {
      const { submit } = useEmailAuthAttempt({
        mode: "signup", email: verified.email, password: "fixture-password",
        onFocusField: () => {}, onSwitchToLogin: () => {}, onSessionEstablished, onSignedIn,
      });
      useEffect(() => { mounted.resolve(submit); }, [submit]);
      return null;
    }
    const { root } = await tui.createRoot();
    try {
      await act(async () => { root.render(createElement(EmailAttempt)); });
      const submit = await mounted.promise;
      await act(async () => { submit(); });
      expect(signup).toHaveBeenCalledTimes(1);
      user.mockReturnValue(verified);
      token.mockReturnValue("fixture-session");
      await tui.destroy();
      response.resolve(verified);
      expect(await established.promise).toEqual(verified);
      expect(session.adoptSession).toHaveBeenCalledWith("fixture-session", verified);
      expect(session.refreshSession).toHaveBeenCalledTimes(1);
      expect(onSessionEstablished).toHaveBeenCalledWith(verified);
      expect(onSignedIn).not.toHaveBeenCalled();
    } finally {
      response.resolve(verified);
      token.mockRestore();
      user.mockRestore();
      signup.mockRestore();
      session.restore();
      await tui.destroy();
    }
  });

  test("an upgrade continuation has priority, marks the same account due once, and never marks a different account", async () => {
    const runUpgradeSignup = async (afterContinuationUser: AuthUser) => {
      const session = installAccountSession();
      const user = spyOn(apiClient, "getCurrentUser").mockReturnValue(verified);
      const token = spyOn(apiClient, "getSessionToken").mockReturnValue("fixture-session");
      const signup = spyOn(apiClient, "signUp").mockResolvedValue(verified);
      const flow = Promise.withResolvers<void>();
      const continued = Promise.withResolvers<void>();
      const { setup, root } = await tui.createRoot();
      try {
        await act(async () => { root.render(createElement(AuthDialogHost)); });
        await act(async () => {
          requestAuthDialog({ mode: "signup", placement: "upgrade", onSignedIn: () => {
            continued.resolve();
            return flow.promise;
          } });
        });
        await tui.waitForFrameToContain("Create Account");
        await act(async () => { await setup.mockInput.typeText(verified.email); });
        await tui.emitKeypress({ name: "tab" });
        await act(async () => { await setup.mockInput.typeText("fixture-password"); });
        await tui.clickFrameText("Create Account");
        expect(await Promise.race([continued.promise.then(() => true), Bun.sleep(1000).then(() => false)])).toBe(true);
        expect(isAuthDialogOpen()).toBe(false);
        expect(heardFromDueAccount()).not.toBe(verified.id);
        user.mockReturnValue(afterContinuationUser);
        await act(async () => { flow.resolve(); });
      } finally {
        flow.resolve();
        token.mockRestore();
        user.mockRestore();
        signup.mockRestore();
        session.restore();
        await tui.destroy();
      }
    };

    try {
      await runUpgradeSignup(verified);
      expect(heardFromDueAccount()).toBe(verified.id);
      expect(takeHeardFromDue(verified.id)).toBe(true);
      expect(takeHeardFromDue(verified.id)).toBe(false);

      await runUpgradeSignup({ ...verified, id: "different-account" });
      expect(heardFromDueAccount()).not.toBe(verified.id);
    } finally {
      takeHeardFromDue(verified.id);
    }
  });

  const unverified = { ...verified, emailVerified: false };

  function startUnverifiedSession() {
    apiClient.setSessionToken("fixture-a");
    apiClient.restoreCachedUser(unverified);
    expect(apiClient.getConfirmedDisplayUser()).toMatchObject({ id: verified.id, emailVerified: false });
  }

  test("a pre-marked account survives Strict Mode replay and remount while eligibility is pending", async () => {
    startUnverifiedSession();
    const response = Promise.withResolvers<{ ask: boolean; settled: boolean }>();
    const read = spyOn(apiClient, "getHeardFrom").mockReturnValue(response.promise);
    const shown = spyOn(apiClient, "reportHeardFromShown").mockResolvedValue(undefined);
    const skip = spyOn(apiClient, "skipHeardFrom").mockResolvedValue(undefined);
    const { root } = await tui.createRoot();
    // Mount under an existing StrictMode boundary so React replays the
    // effects even though the renderer itself supplies a non-strict root.
    let remount: (key: string) => void;
    function Parent() {
      const [key, setKey] = useState<string | null>(null);
      remount = setKey;
      return key ? createElement(HeardFromQuestionHost, { key }) : null;
    }
    const mount = (key: string) => act(async () => { remount(key); });
    try {
      markHeardFromDue(verified.id);
      await act(async () => { root.render(createElement(StrictMode, null, createElement(Parent))); });
      await mount("first");
      expect(heardFromDueAccount()).toBe(verified.id);
      expect(read.mock.calls[0]?.[0]?.aborted).toBe(true);
      expect(read.mock.calls.at(-1)?.[0]?.aborted).toBe(false);
      await mount("second");
      expect(heardFromDueAccount()).toBe(verified.id);
      await act(async () => { response.resolve({ ask: true, settled: false }); });
      await tui.waitForFrameToContain("Where did you hear");
      expect(heardFromDueAccount()).toBeNull();
      await mount("third");
      expect(shown).toHaveBeenCalledTimes(1);
      expect(skip).not.toHaveBeenCalled();
    } finally {
      await tui.destroy();
      takeHeardFromDue(verified.id);
      apiClient.setSessionToken(null);
      for (const spy of [skip, shown, read]) spy.mockRestore();
    }
  });

  test("a replacement credential cannot receive the cached account's question or Skip", async () => {
    startUnverifiedSession();
    const read = spyOn(apiClient, "getHeardFrom").mockResolvedValue({ ask: true, settled: false });
    const shown = spyOn(apiClient, "reportHeardFromShown").mockResolvedValue(undefined);
    const skip = spyOn(apiClient, "skipHeardFrom").mockResolvedValue(undefined);
    const { root } = await tui.createRoot();
    try {
      markHeardFromDue(verified.id);
      await act(async () => { root.render(createElement(HeardFromQuestionHost)); });
      await tui.waitForFrameToContain("Where did you hear");
      expect(shown).toHaveBeenCalledTimes(1);
      await act(async () => { apiClient.setSessionToken("fixture-b"); });
      expect(apiClient.getCurrentUser()?.id).toBe(verified.id);
      expect(apiClient.getConfirmedDisplayUser()).toBeNull();
      await tui.emitKeypress({ name: "escape" });
      expect(skip).not.toHaveBeenCalled();
      await act(async () => { markHeardFromDue(verified.id); });
      await tui.renderFrames();
      expect(shown).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledTimes(1);
      expect(heardFromDueAccount()).toBe(verified.id);
      read.mockResolvedValue({ ask: false, settled: true });
      await act(async () => { apiClient.restoreCachedUser(unverified); });
      expect(read).toHaveBeenCalledTimes(2);
      expect(heardFromDueAccount()).toBeNull();
      expect(shown).toHaveBeenCalledTimes(1);
    } finally {
      await tui.destroy();
      takeHeardFromDue(verified.id);
      apiClient.setSessionToken(null);
      for (const spy of [skip, shown, read]) spy.mockRestore();
    }
  });

  test("confirmation resend waits for the replacement credential's account", async () => {
    startUnverifiedSession();
    const getSession = spyOn(apiClient, "getSession").mockResolvedValue(unverified);
    const send = spyOn(apiClient, "sendVerification").mockResolvedValue({ sent: true });
    const { root } = await tui.createRoot();
    try {
      await act(async () => { root.render(createElement(CloudVerificationPanel, {
        accountId: verified.id, onVerified: () => {}, onContinueFree: () => {},
      })); });
      await act(async () => { apiClient.setSessionToken("fixture-b"); });
      expect(apiClient.getCurrentUser()?.id).toBe(verified.id);
      await tui.emitKeypress({ name: "r" });
      expect(send).not.toHaveBeenCalled();
      await act(async () => { apiClient.restoreCachedUser(unverified); });
      await tui.emitKeypress({ name: "r" });
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      await tui.destroy();
      apiClient.setSessionToken(null);
      send.mockRestore();
      getSession.mockRestore();
    }
  });

  for (const timing of ["during eligibility", "with the question open"]) {
    test(`switching accounts ${timing} discards the question without a skip`, async () => {
      startUnverifiedSession();
      const response = Promise.withResolvers<{ ask: boolean; settled: boolean }>();
      const read = spyOn(apiClient, "getHeardFrom").mockReturnValue(response.promise);
      const shown = spyOn(apiClient, "reportHeardFromShown").mockResolvedValue(undefined);
      const skip = spyOn(apiClient, "skipHeardFrom").mockResolvedValue(undefined);
      const answer = spyOn(apiClient, "answerHeardFrom").mockResolvedValue(undefined);
      const { root } = await tui.createRoot();
      const eligible = () => act(async () => { response.resolve({ ask: true, settled: false }); });
      const visible = timing === "with the question open";
      try {
        markHeardFromDue(verified.id);
        await act(async () => { root.render(createElement(HeardFromQuestionHost)); });
        expect(read).toHaveBeenCalledTimes(1);
        if (visible) {
          await eligible();
          await tui.waitForFrameToContain("Where did you hear");
        }
        await act(async () => {
          apiClient.setSessionToken("fixture-b");
          apiClient.restoreCachedUser({ ...verified, id: "different-account" });
        });
        if (!visible) await eligible();
        await tui.renderFrames();
        expect(shown).toHaveBeenCalledTimes(visible ? 1 : 0);
        expect(tui.frame()).not.toContain("Where did you hear");
        await tui.emitKeypress({ name: "escape" });
        expect(skip).not.toHaveBeenCalled();
        expect(answer).not.toHaveBeenCalled();
      } finally {
        await tui.destroy();
        takeHeardFromDue(verified.id);
        apiClient.setSessionToken(null);
        for (const spy of [answer, skip, shown, read]) spy.mockRestore();
      }
    });
  }

  test("stale question callbacks cannot write ahead of the account change render", async () => {
    const write = mock(async () => {});
    for (const choice of [null, { answer: "search" }, { answer: "youtube", note: "channel" }] as const) {
      let current = true;
      await runHeardFromQuestion({
        isCurrent: () => current,
        getState: async () => ({ ask: true, settled: false }),
        reportShown: write,
        skip: write,
        answer: write,
        ask: async (shown, picked) => {
          current = false;
          shown();
          picked("youtube");
          return choice;
        },
      });
    }
    expect(write).not.toHaveBeenCalled();
  });

  test("a sign-up's dialog and the two questions after it come one at a time, each with its own keys", async () => {
    const config = createDefaultConfig("");
    config.onboardingComplete = true;
    let state = createInitialState(config);
    const listeners = new Set<() => void>();
    const store = {
      getState: () => state,
      subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      dispatch: (action: AppAction) => { state = appReducer(state, action); for (const listener of listeners) listener(); },
    };
    const later = pastResendCooldown();
    const fresh = { ...unverified, createdAt: new Date().toISOString() };
    const signup = spyOn(apiClient, "signUp").mockImplementation(async () => {
      apiClient.setSessionToken("fixture-a");
      apiClient.restoreCachedUser(fresh);
      return fresh;
    });
    const getSession = spyOn(apiClient, "getSession").mockImplementation(async () => fresh);
    const send = spyOn(apiClient, "sendVerification").mockRejectedValue(new Error("Not now"));
    const read = spyOn(apiClient, "getHeardFrom").mockResolvedValue({ ask: true, settled: false });
    const shown = spyOn(apiClient, "reportHeardFromShown").mockResolvedValue(undefined);
    const session = installAccountSession();
    const pluginRegistry = new PluginRegistry(createTestDataProvider(), new JsonTickerRepository(), new JsonPersistence());
    const registryBefore = getSharedRegistry();
    let behind = 0;
    let openAnother = () => {};
    function Behind() {
      const dialog = useDialog();
      openAnother = () => { void dialog.alert({ content: () => createElement(Text, null, "Another dialog") }); };
      useShortcut((event) => { if (event.name === "escape") behind += 1; }, { allowEditable: true });
      return null;
    }
    const { setup, root } = await tui.createRoot({ width: 110, height: 40 });
    const press = (name: string) => tui.emitKeypress({ name, ...name === "space" ? { sequence: " " } : {} }, { trackPropagation: true });
    try {
      await act(async () => {
        root.render(createElement(AppContext.Provider, { value: store }, createElement(TestDialogProvider, null,
          createElement(Behind), createElement(AuthDialogHost),
          createElement(CompanyPickerHost, { pluginRegistry }), createElement(HeardFromQuestionHost))));
      });
      await act(async () => { requestAuthDialog({ mode: "signup", placement: "command-bar" }); });
      await tui.waitForFrameToContain("Create Account");
      await act(async () => { await setup.mockInput.typeText(fresh.email); });
      await tui.emitKeypress({ name: "tab" });
      await act(async () => { await setup.mockInput.typeText("fixture-password"); });
      await tui.clickFrameText("Create Account");
      // The dialog's own step first, with its keys.
      expect(await tui.waitForFrameToContain(`Confirm ${fresh.email}`)).not.toContain("Which companies");
      await tui.renderFrames();
      expect(tui.frame()).not.toContain("Which companies");
      const sent = send.mock.calls.length;
      await act(async () => { openAnother(); });
      await tui.waitForFrameToContain("Another dialog");
      await press("r");
      expect(send).toHaveBeenCalledTimes(sent);
      await press("escape");
      expect(isAuthDialogOpen()).toBe(true);
      await press("r");
      expect(send).toHaveBeenCalledTimes(sent + 1);
      await press("c");
      expect(isAuthDialogOpen()).toBe(false);
      expect(await tui.waitForFrameToContain("Which companies do you follow?")).not.toContain("Where did you hear");

      // A dialog opened over the question, or the command bar, has the keys until it closes.
      await act(async () => { requestEmailConfirmation(); });
      await tui.waitForFrameToContain(`Confirm ${fresh.email}`);
      await press("c");
      expect(isAuthDialogOpen()).toBe(false);
      behind = 0;
      await act(async () => { store.dispatch({ type: "SET_COMMAND_BAR", open: true }); });
      await press("escape");
      expect(behind).toBe(1);
      // The bar had the keyboard: the card's search takes it back.
      await act(async () => {
        setup.renderer.currentFocusedRenderable?.blur();
        store.dispatch({ type: "SET_COMMAND_BAR", open: false });
      });
      for (let wait = 0; wait < 40 && !setup.renderer.currentFocusedRenderable; wait += 1) await settleFrame(setup);
      await act(async () => { await setup.mockInput.typeText("zq"); });
      await tui.waitForFrameToContain("zq");
      await press("escape");
      expect(behind).toBe(1);

      for (const key of ["right", "space", "right", "space"]) await press(key);
      await tui.waitForFrameToContain("Follow 2 companies");
      await press("enter");
      expect(await tui.waitForFrameToContain("Where did you hear")).not.toContain("Which companies");
    } finally {
      await tui.destroy();
      takeHeardFromDue(fresh.id);
      apiClient.setSessionToken(null);
      session.restore();
      setSharedRegistryForTests(registryBefore);
      for (const spy of [shown, read, send, getSession, signup, later]) spy.mockRestore();
    }
  });

  test("a standalone confirmation makes the verified account due only after the dialog", async () => {
    const pending = { ...verified, emailVerified: false };
    const user = spyOn(apiClient, "getCurrentUser").mockReturnValue(pending);
    const getSession = spyOn(apiClient, "getSession").mockResolvedValue(pending);
    const send = spyOn(apiClient, "sendVerification").mockResolvedValue({ sent: true });
    const { root } = await tui.createRoot();
    try {
      await act(async () => { root.render(createElement(AuthDialogHost)); });
      await act(async () => { expect(requestEmailConfirmation()).toBe(true); });
      await tui.waitForFrameToContain(`Confirm ${verified.email}`);
      expect(heardFromDueAccount()).not.toBe(verified.id);
      const other = { ...verified, id: "different-account" };
      user.mockReturnValue(other);
      getSession.mockResolvedValue(other);
      await tui.emitKeypress({ name: "enter" });
      expect(heardFromDueAccount()).toBeNull();
      expect(isAuthDialogOpen()).toBe(true);

      user.mockReturnValue(verified);
      getSession.mockResolvedValue(verified);
      await tui.emitKeypress({ name: "enter" });
      expect(isAuthDialogOpen()).toBe(false);
      expect(takeHeardFromDue(verified.id)).toBe(true);
    } finally {
      takeHeardFromDue(verified.id);
      send.mockRestore();
      getSession.mockRestore();
      user.mockRestore();
      await tui.destroy();
    }
  });
});

describe("the account form's keyboard", () => {
  const tui = createOpenTuiTestHarness();
  const type = (text: string) => act(async () => { await tui.setup().mockInput.typeText(text); });
  // In a browser or the desktop app a press on a button takes the focus off the field; a terminal's leaves it.
  const press = async (label: string) => {
    await act(async () => { tui.setup().renderer.currentFocusedRenderable?.blur(); });
    await tui.clickFrameText(label);
    await tui.renderFrames();
  };

  test("a press or a refusal gives it back to the field it belongs to, the current one too", async () => {
    const { root } = await tui.createRoot();
    await act(async () => { root.render(createElement(AuthDialogHost)); });
    let refuse = (_reason: Error) => {};
    const signin = spyOn(apiClient, "signIn").mockImplementation(() => new Promise((_resolve, reject) => { refuse = reject; }));
    const signup = spyOn(apiClient, "signUp").mockRejectedValue(new Error("fetch failed"));
    const refused = async () => {
      await tui.waitForFrameToContain("Signing you in...");
      await act(async () => { refuse(new Error("Invalid email or password")); });
      await tui.waitForFrameToContain("Email or password is incorrect.");
    };
    try {
      await act(async () => { requestAuthDialog({ mode: "signup", placement: "command-bar" }); });
      await tui.waitForFrameToContain("Log in instead");
      await press("Log in instead");
      await type("fixture@example.invalid");
      // The password is missing: the first press moves to it, the second finds it current.
      await press("Log In");
      await press("Log In");
      expect(signin).not.toHaveBeenCalled();
      await type("first");
      await press("Log In");
      await refused();
      await type("-again");
      await press("Log In");
      expect(signin.mock.calls).toEqual([["fixture@example.invalid", "first"], ["fixture@example.invalid", "first-again"]]);
      await refused();
      await press("Sign up instead");
      await type("new-password");
      await tui.emitKeypress({ name: "home" });
      await press("show");
      await type("a-");
      await press("hide");
      await type("very-");
      await press("Create Account");
      expect(signup.mock.calls.map(([email, , , password]) => [email, password])).toEqual([["fixture@example.invalid", "a-very-new-password"]]);
    } finally {
      signin.mockRestore();
      signup.mockRestore();
      await tui.destroy();
    }
  });

  test("setup's account step gives it back too", async () => {
    const config = createDefaultConfig("");
    config.onboardingComplete = false;
    config.onboardingProgress = { version: 1, stage: "account", rerun: true };
    const state = createInitialState(config);
    const store = { dispatch: () => {}, getState: () => state, subscribe: () => () => {} };
    const registryBefore = getSharedRegistry();
    // The step gives the field the keyboard a moment after the press.
    const typeInField = async (text: string) => {
      for (let wait = 0; wait < 40 && !tui.setup().renderer.currentFocusedRenderable; wait += 1) await settleFrame(tui.setup());
      await type(text);
    };
    let refuse = (_reason: Error) => {};
    const signup = spyOn(apiClient, "signUp").mockImplementation(() => new Promise((_resolve, reject) => { refuse = reject; }));
    const { root } = await tui.createRoot({ width: 100, height: 40 });
    try {
      await act(async () => {
        root.render(createElement(AppContext.Provider, { value: store },
          createElement(TestDialogProvider, null, createElement(OnboardingWizard, {
            pluginRegistry: new PluginRegistry(),
            importBrokerPositions: async () => ({ imported: 0, skipped: 0, errors: [], totalImported: 0 }),
            onComplete: () => {},
          }))));
      });
      // The first press starts on the empty email, the second finds it current.
      await tui.waitForFrameToContain("Connect Gloom Cloud");
      await press("Continue");
      await press("Continue");
      await tui.waitForFrameToContain("Enter your email address.");
      await typeInField("fixture@example.invalid");
      await press("Continue");
      await press("Continue");
      await tui.waitForFrameToContain("Enter your password.");
      await typeInField("first-one");
      await press("Continue");
      await tui.waitForFrameToContain("Creating your account...");
      await act(async () => { refuse(new Error("fetch failed")); });
      await tui.waitForFrameToExclude("Creating your account...");
      await typeInField("-again");
      await press("Continue");
      expect(signup.mock.calls.map(([email, , , password]) => [email, password]))
        .toEqual([["fixture@example.invalid", "first-one"], ["fixture@example.invalid", "first-one-again"]]);
    } finally {
      signup.mockRestore();
      await tui.destroy();
      setSharedRegistryForTests(registryBefore);
    }
  });
});

describe("an account request nobody answered", () => {
  const tui = createOpenTuiTestHarness();
  const type = (text: string) => act(async () => { await tui.setup().mockInput.typeText(text); });
  const NO_ANSWER = "Gloom did not answer.";
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  // The words of a connection that closed, without its code: all the desktop's bridge hands on.
  const dropped = () => new Error("ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()");
  /** The account requests sent, each answered by `answer` or failed with the error it returns. */
  function serve(answer: (path: string) => Response | Error): string[] {
    const sent: string[] = [];
    setCloudApiFetchTransport(async (url) => {
      const path = new URL(url).pathname;
      if (!/\/auth\/(sign-|send-verification)|\/account$/.test(path)) return json(404, { message: "Not here" });
      sent.push(path.split("/").slice(-2).join("/"));
      const result = answer(path);
      if (result instanceof Error) throw result;
      return result;
    });
    return sent;
  }

  test("is said plainly in the dialog, sent again only by a press, and the server's own refusal stays as it is", async () => {
    let answer: () => Response | Error = dropped;
    const sent = serve(() => answer());
    const { root } = await tui.createRoot();
    try {
      await act(async () => { root.render(createElement(AuthDialogHost)); });
      await act(async () => { requestAuthDialog({ mode: "signup", placement: "command-bar" }); });
      await tui.waitForFrameToContain("Log in instead");
      await type("fixture@example.invalid");
      await tui.emitKeypress({ name: "tab" });
      await type("fixture-password");
      await tui.clickFrameText("Create Account");
      const frame = await tui.waitForFrameToContain(NO_ANSWER);
      expect(frame).not.toContain("socket");
      expect(sent).toEqual(["sign-up/email"]);
      answer = () => json(403, { message: "Sign-ups are closed." });
      await tui.clickFrameText("Create Account");
      expect(await tui.waitForFrameToContain("Sign-ups are closed.")).not.toContain(NO_ANSWER);
      expect(sent).toEqual(["sign-up/email", "sign-up/email"]);
      // A login too, whose connection's words can sound like a refused password.
      answer = () => new Error("write EPROTO: wrong version number");
      await tui.clickFrameText("Log in instead");
      await tui.waitForFrameToContain("Log in to Gloom Cloud");
      await type("fixture-password");
      await tui.clickFrameText("Log In");
      expect(await tui.waitForFrameToContain(NO_ANSWER)).not.toContain("incorrect");
    } finally {
      setCloudApiFetchTransport(null);
      await tui.destroy();
    }
  });

  test("is said the same way for the confirmation link, wherever it is asked for, and for the account itself", async () => {
    let answer: () => Response | Error = dropped;
    const sent = serve(() => answer());
    const user = { id: "no-answer", email: "fixture@example.invalid", emailVerified: false, username: "fixture" } as AuthUser;
    apiClient.setSessionToken("fixture-session");
    apiClient.restoreCachedUser(user);
    const getSession = spyOn(apiClient, "getSession").mockResolvedValue(user);
    const later = pastResendCooldown();
    const { root } = await tui.createRoot();
    try {
      await act(async () => { root.render(createElement(AuthDialogHost)); });
      await act(async () => { expect(requestEmailConfirmation()).toBe(true); });
      expect(await tui.waitForFrameToContain(NO_ANSWER)).not.toContain("socket");
      expect(sent).toEqual(["auth/send-verification"]);
      answer = () => json(429, { message: "Too many emails. Try again in an hour." });
      await tui.emitKeypress({ name: "r" });
      expect(await tui.waitForFrameToContain("Too many emails.")).not.toContain(NO_ANSWER);
      expect(sent).toHaveLength(2);

      const commands: CommandDef[] = [];
      registerCloudAuthCommands({ registerCommand: (command: CommandDef) => { commands.push(command); } } as unknown as GloomPluginContext);
      const resend = async () => { await commands.find((command) => command.id === "auth-resend-verification")!.execute(); };
      await expect(resend()).rejects.toThrow("Too many emails.");
      answer = dropped;
      await expect(resend()).rejects.toThrow(NO_ANSWER);

      const said: Array<string | undefined> = [];
      const remove = () => deleteAccountConfirmingSession({
        remove: (password) => apiClient.deleteAccount(password),
        askPassword: () => {},
        deleted: async () => {},
        setBusy: () => {},
        setMessage: (message) => { if (message?.tone === "error") said.push(message.text); },
      });
      await remove();
      answer = () => json(409, { message: "Cancel your plan first." });
      await remove();
      expect(said).toEqual([expect.stringContaining(NO_ANSWER), "Cancel your plan first."]);
    } finally {
      later.mockRestore();
      getSession.mockRestore();
      setCloudApiFetchTransport(null);
      apiClient.setSessionToken(null);
      await tui.destroy();
    }
  });

  test("is no refused password in setup, where the same press signs up or logs in", async () => {
    const config = createDefaultConfig("");
    config.onboardingComplete = false;
    config.onboardingProgress = { version: 1, stage: "account", rerun: true };
    const state = createInitialState(config);
    const store = { dispatch: () => {}, getState: () => state, subscribe: () => () => {} };
    const registryBefore = getSharedRegistry();
    let login: () => Response | Error = dropped;
    const sent = serve((path) => path.includes("/sign-up/")
      ? json(422, { code: "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL", message: "User already exists. Use another email." })
      : login());
    const { root } = await tui.createRoot({ width: 100, height: 40 });
    const typeInField = async (text: string) => {
      for (let wait = 0; wait < 40 && !tui.setup().renderer.currentFocusedRenderable; wait += 1) await settleFrame(tui.setup());
      await type(text);
    };
    try {
      await act(async () => {
        root.render(createElement(AppContext.Provider, { value: store },
          createElement(TestDialogProvider, null, createElement(OnboardingWizard, {
            pluginRegistry: new PluginRegistry(),
            importBrokerPositions: async () => ({ imported: 0, skipped: 0, errors: [], totalImported: 0 }),
            onComplete: () => {},
          }))));
      });
      await tui.waitForFrameToContain("Connect Gloom Cloud");
      await tui.clickFrameText("Continue");
      await typeInField("fixture@example.invalid");
      await tui.clickFrameText("Continue");
      await tui.waitForFrameToContain("Password");
      await typeInField("fixture-password");
      await tui.clickFrameText("Continue");
      const frame = await tui.waitForFrameToContain(NO_ANSWER);
      expect(frame).not.toContain("did not match");
      expect(frame).not.toContain("socket");
      login = () => json(401, { code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid email or password" });
      await tui.clickFrameText("Continue");
      await tui.waitForFrameToContain("This email already has an account");
      expect(sent).toEqual(["sign-up/email", "sign-in/email", "sign-up/email", "sign-in/email"]);
    } finally {
      setCloudApiFetchTransport(null);
      await tui.destroy();
      setSharedRegistryForTests(registryBefore);
    }
  });
});

describe("the account form's way in through the browser", () => {
  const tui = createOpenTuiTestHarness();

  test("the terminal offers it, points an account without a password to it and is back when it is cancelled", async () => {
    const { setup, root } = await tui.createRoot();
    await act(async () => { root.render(createElement(AuthDialogHost)); });
    const signup = spyOn(apiClient, "signUp").mockRejectedValue(new Error("User already exists USER_ALREADY_EXISTS"));
    const start = spyOn(apiClient, "startDeviceSignIn").mockReturnValue(new Promise(() => {}));
    try {
      await act(async () => { expect(requestAuthDialog({ mode: "signup", placement: "command-bar" })).toBe(true); });
      const form = await tui.waitForFrameToContain("Sign up with the browser instead");
      // Google and GitHub are the browser app's buttons.
      expect(form).not.toContain("Continue with Google");
      expect(form).not.toContain("Signed up with Google or GitHub?");

      await act(async () => { await setup.mockInput.typeText("fixture@example.invalid"); });
      await tui.emitKeypress({ name: "tab" });
      await act(async () => { await setup.mockInput.typeText("fixture-password"); });
      await tui.clickFrameText("Create Account");
      await tui.waitForFrameToContain("That email already has an account.");
      await tui.waitForFrameToContain("Signed up with Google or GitHub?");
      expect(tui.frame()).toContain("Sign in with the browser instead");

      await tui.emitKeypress({ name: "g", ctrl: true });
      await tui.waitForFrameToContain("Continue in your browser or scan the code.");
      expect(start).toHaveBeenCalledTimes(1);
      // Its keys are its own: none of them lands in the form under it.
      await act(async () => { await setup.mockInput.typeText("xyz"); });
      await tui.emitKeypress({ name: "escape" }, { trackPropagation: true });
      await tui.waitForFrameToExclude("Continue in your browser or scan the code.");
      expect(isAuthDialogOpen()).toBe(true);
      signup.mockClear();
      await act(async () => { await setup.mockInput.typeText("other-password"); });
      await tui.clickFrameText("Create Account");
      expect(signup.mock.calls.map(([email, , , password]) => [email, password])).toEqual([["fixture@example.invalid", "other-password"]]);
      await tui.waitForFrameToContain("That email already has an account.");
      await tui.emitKeypress({ name: "escape" });
      expect(isAuthDialogOpen()).toBe(false);
    } finally {
      start.mockRestore();
      signup.mockRestore();
      await tui.destroy();
    }
  });

  for (const closing of ["by itself", "with Esc once it was approved"]) {
    test(`a sign-in through the browser that closes ${closing} ends the form's request, once`, async () => {
      const user: AuthUser = {
        id: "browser-sign-in", email: "fixture@example.invalid", emailVerified: true, username: "fixture",
        name: "Fixture", image: null, plan: "free", createdAt: "", updatedAt: "",
      };
      const previous = accountSession;
      registerAccountSession({
        adoptSession: () => {}, applyExternalSession: () => {},
        refreshSession: async () => {}, refreshExternalSession: async () => {},
      });
      const start = spyOn(apiClient, "startDeviceSignIn").mockResolvedValue({
        deviceCode: "device", userCode: "ABCD-EFGH", verificationUri: "https://example.invalid/link",
        expiresAt: new Date(Date.now() + 60_000).toISOString(), pollIntervalMs: 1_000,
      });
      const poll = spyOn(apiClient, "pollDeviceSignIn").mockResolvedValue({ status: "approved", sessionToken: "fixture-session", user });
      const onSignedIn = mock(() => {});
      const { root } = await tui.createRoot();
      try {
        await act(async () => { root.render(createElement(AuthDialogHost)); });
        await act(async () => { requestAuthDialog({ mode: "signup", placement: "command-bar", onSignedIn }); });
        await tui.waitForFrameToContain("Sign up with the browser instead");
        await tui.emitKeypress({ name: "g", ctrl: true });
        await tui.waitForFrameToContain(`Approved as ${user.email}`);
        if (closing !== "by itself") await tui.emitKeypress({ name: "escape" }, { trackPropagation: true });
        await tui.waitForFrameToExclude("Approved as");
        expect(isAuthDialogOpen()).toBe(false);
        expect(onSignedIn.mock.calls).toEqual([[user]] as never);
      } finally {
        poll.mockRestore();
        start.mockRestore();
        registerAccountSession(previous);
        await tui.destroy();
      }
    });
  }

  test("a refused password gets the same pointer, a failed request does not", () => {
    expect(classifyAccountError(new Error("Invalid email or password"), "login").passwordAsked).toBe(true);
    expect(classifyAccountError(new Error("User already exists USER_ALREADY_EXISTS"), "signup").passwordAsked).toBe(true);
    expect(classifyAccountError(new Error("fetch failed"), "login").passwordAsked).toBeUndefined();
    expect(classifyAccountError(new Error("fetch failed"), "signup").passwordAsked).toBeUndefined();
  });

  test("the browser app keeps its own two buttons instead", async () => {
    expect(offersBrowserSignIn("web")).toBe(false);
    for (const target of ["desktop", "tui"] as const) expect(offersBrowserSignIn(target)).toBe(true);

    const previousTarget = getCurrentPluginTarget();
    setCurrentPluginTarget("web");
    const { root } = await tui.createRoot();
    try {
      await act(async () => { root.render(createElement(AuthDialogHost)); });
      await act(async () => { expect(requestAuthDialog({ mode: "login", placement: "command-bar" })).toBe(true); });
      const form = await tui.waitForFrameToContain("Forgot password?");
      expect(form).not.toContain("with the browser instead");
      await tui.emitKeypress({ name: "escape" });
      expect(isAuthDialogOpen()).toBe(false);
    } finally {
      setCurrentPluginTarget(previousTarget);
      await tui.destroy();
    }
  });
});

describe("what an opening of the account form is counted for", () => {
  allowTelemetryInTests();
  const tui = createOpenTuiTestHarness();
  const EMAIL = "typed-fixture@example.invalid";
  const PASSWORD = "typed-password";
  const signup = "ACCOUNT-SIGNUP", login = "ACCOUNT-LOGIN", submit = "ACCOUNT-SUBMIT", browser = "ACCOUNT-BROWSER";
  const paste = (text: string) => act(async () => { await tui.setup().mockInput.pasteBracketedText(text); });
  const open = (mode: "signup" | "login") => act(async () => {
    expect(requestAuthDialog({ mode, placement: "fixture-placement" })).toBe(true);
  });
  const chord = (name: string) => tui.emitKeypress({ name, ctrl: true });

  /** What an app on `target` sends for `work`, each name with its count. The sign-up is refused twice: the derived username, then the retry. */
  async function countsFor(
    work: () => Promise<void>,
    { target = "tui", config = {} }: { target?: "tui" | "desktop" | "web"; config?: Parameters<typeof usageCountsEnabled>[0] } = {},
  ): Promise<Record<string, number>> {
    const previousTarget = getCurrentPluginTarget();
    const surface = target === "tui" ? "terminal" : target;
    const host = { surface, isEnabled: () => usageCountsEnabled(config, process.env), getInstallId: () => "fixture-install" } as const;
    const sent: UsageCountsPayload[] = [];
    let refusals = 0;
    const signUp = spyOn(apiClient, "signUp").mockImplementation(async () => {
      refusals += 1;
      throw new Error(refusals % 2 ? "USERNAME_IS_ALREADY_TAKEN" : "Fixture refusal");
    });
    const signIn = spyOn(apiClient, "signIn").mockRejectedValue(new Error("Invalid email or password"));
    const start = spyOn(apiClient, "startDeviceSignIn").mockReturnValue(new Promise(() => {}));
    setCurrentPluginTarget(target);
    // Whatever other tests counted with no app to send it.
    installUsageCounter({ ...host, isEnabled: () => false })();
    const uninstall = installUsageCounter({ ...host, send: async (payload) => { sent.push(payload); } });
    try {
      await work();
      await flushUsageCounts();
    } finally {
      uninstall();
      setCurrentPluginTarget(previousTarget);
      start.mockRestore();
      signIn.mockRestore();
      signUp.mockRestore();
      await tui.destroy();
    }
    if (sent.length === 0) return {};
    // The whole payload: fixed names and numbers, so nothing typed, refused or placed is in it.
    const counts = sent[0]!.counts;
    expect(sent).toEqual([{ installId: "fixture-install", surface, appVersion: VERSION, counts }]);
    for (const entry of counts) {
      expect(entry).toEqual({ fn: expect.stringMatching(/^ACCOUNT-(SIGNUP|LOGIN|SUBMIT|BROWSER)$/), opened: expect.any(Number), restored: 0 });
    }
    return Object.fromEntries(counts.map(({ fn, opened }) => [fn, opened]));
  }

  /** Pasted: the gate, made for the browser's own fields, holds every key back from a terminal's. */
  async function fillIn() {
    await paste(EMAIL);
    await tui.emitKeypress({ name: "tab" });
    await paste(PASSWORD);
  }

  /** Every step the form has, more than once: the modes there and back, two refused sign-ups, the browser's way in. */
  async function takeEveryStep(browserSays: string | null) {
    await chord("l");
    await tui.waitForFrameToContain("Sign up instead");
    await chord("l");
    await fillIn();
    for (let press = 0; press < 2; press += 1) {
      await tui.clickFrameText("Create Account");
      await tui.waitForFrameToContain("Fixture refusal");
    }
    for (let press = 0; browserSays && press < 2; press += 1) {
      await chord("g");
      await tui.waitForFrameToContain(browserSays);
      await tui.emitKeypress({ name: "escape" }, { trackPropagation: true });
      await tui.waitForFrameToExclude(browserSays);
    }
  }

  async function useDialogTwice() {
    const { root } = await tui.createRoot({ width: 100, height: 40 });
    await act(async () => { root.render(createElement(AuthDialogHost)); });
    await open("signup");
    await tui.waitForFrameToContain("Create Account");
    await takeEveryStep(offersBrowserSignIn() ? "Continue in your browser or scan the code." : null);
    await tui.emitKeypress({ name: "escape" });
    expect(isAuthDialogOpen()).toBe(false);
    await open("login");
    await tui.waitForFrameToContain("Forgot password?");
    await fillIn();
    await tui.clickFrameText("Log In");
    await tui.waitForFrameToContain("Email or password is incorrect.");
    await tui.emitKeypress({ name: "escape" });
  }

  test("the account dialog counts each once an opening, on the desktop and in the terminal", async () => {
    for (const target of ["tui", "desktop"] as const) {
      expect(await countsFor(useDialogTwice, { target })).toEqual({ [signup]: 1, [login]: 2, [submit]: 1, [browser]: 1 });
    }
  });

  test("nothing is counted with the counts, telemetry or the cloud off, nor from the browser app", async () => {
    // Turned on again before they would go out: what was done while they were off stays out.
    const config = { telemetry: { usage: false } };
    expect(await countsFor(async () => { await useDialogTwice(); config.telemetry.usage = true; }, { config })).toEqual({});
    for (const name of ["DO_NOT_TRACK", "GLOOMBERB_NO_TELEMETRY"]) {
      process.env[name] = "1";
      expect(await countsFor(useDialogTwice)).toEqual({});
      delete process.env[name];
    }
    applyCloudSwitch({ disabledPlugins: [GLOOM_CLOUD_PLUGIN_ID] });
    try {
      expect(await countsFor(useDialogTwice)).toEqual({});
    } finally {
      applyCloudSwitch({});
    }
    expect(await countsFor(useDialogTwice, { target: "web" })).toEqual({});
  });

  test("automation counts nothing, nor does what follows in a form it opened or took a step in", async () => {
    expect(await countsFor(async () => {
      const { root } = await tui.createRoot({ width: 100, height: 40 });
      await act(async () => { root.render(createElement(AuthDialogHost)); });
      await runAutomated(() => open("signup"));
      await chord("l");
      await tui.emitKeypress({ name: "escape" });
      await open("signup");
      await runAutomated(() => chord("l"));
      await chord("g");
    })).toEqual({ [signup]: 1 });
  });

  test("the sign-in code by itself is the browser's way in, and confirming an email is no opening", async () => {
    const account = { id: "unconfirmed", email: EMAIL, emailVerified: false } as AuthUser;
    const user = spyOn(apiClient, "getCurrentUser").mockReturnValue(account);
    const send = spyOn(apiClient, "sendVerification").mockResolvedValue({ sent: true });
    try {
      expect(await countsFor(async () => {
        const { root } = await tui.createRoot();
        await act(async () => { root.render(createElement(AuthDialogHost)); });
        await act(async () => { expect(requestEmailConfirmation()).toBe(true); });
        await tui.waitForFrameToContain(`Confirm ${EMAIL}`);
      })).toEqual({});
    } finally {
      send.mockRestore();
      user.mockRestore();
    }
    expect(await countsFor(async () => {
      const { root } = await tui.createRoot();
      await act(async () => { root.render(createElement(DeviceSignInDialogHost)); });
      await act(async () => { requestDeviceSignInDialog(); requestDeviceSignInDialog(); });
      await tui.waitForFrameToContain("Continue in your browser or scan the code.");
    })).toEqual({ [browser]: 1 });
  });

  test("the sign-in gate is one opening, the code and back included, and sends nothing from the browser app", async () => {
    const showGate = async () => {
      const { root } = await tui.createRoot({ width: 100, height: 90 });
      await act(async () => { root.render(createElement(StrictMode, null, createElement(SignInGate))); });
      await tui.waitForFrameToContain("Create Account");
    };
    const useGate = async () => {
      await showGate();
      await takeEveryStep("Use email instead");
    };
    expect(await countsFor(showGate, { target: "desktop" })).toEqual({ [signup]: 1 });
    expect(await countsFor(useGate, { target: "desktop" })).toEqual({ [signup]: 1, [login]: 1, [submit]: 1, [browser]: 1 });
    expect(await countsFor(useGate, { target: "web" })).toEqual({});
  });

  test("setup's account step is an opening each time it shows, but not to automation or to someone signed in", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "gloom-setup-"));
    const registryBefore = getSharedRegistry();
    /** Set, it keeps what setup dispatches until it is let go. */
    let held: Array<() => void> | null = null;
    const showSetup = async (stage: "research" | "account") => {
      const config = createDefaultConfig(dataDir);
      config.onboardingComplete = false;
      config.onboardingProgress = { version: 1, stage, rerun: true, tickerSymbol: "AAPL" };
      let state = createInitialState(config);
      const listeners = new Set<() => void>();
      const store = {
        getState: () => state,
        subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
        dispatch: (action: AppAction) => {
          const apply = () => { state = appReducer(state, action); for (const listener of listeners) listener(); };
          if (held) held.push(apply);
          else apply();
        },
      };
      const { root } = await tui.createRoot({ width: 110, height: 40 });
      await act(async () => {
        root.render(createElement(AppContext.Provider, { value: store },
          createElement(TestDialogProvider, null, createElement(OnboardingWizard, {
            pluginRegistry: new PluginRegistry(),
            importBrokerPositions: async () => ({ imported: 0, skipped: 0, errors: [], totalImported: 0 }),
            onComplete: () => {},
          }))));
      });
    };
    // The step gives the field the keyboard a moment after it shows.
    const fieldFocused = async () => {
      for (let wait = 0; wait < 40 && !tui.setup().renderer.currentFocusedRenderable; wait += 1) await settleFrame(tui.setup());
    };
    const connect = async () => {
      await tui.waitForFrameToContain("Connect free Cloud");
      await tui.clickFrameText("Connect free Cloud");
    };
    const browserSignIn = async () => {
      await tui.waitForFrameToContain("Connect Gloom Cloud");
      await fieldFocused();
      await tui.emitKeypress({ name: "escape" });
      await tui.emitKeypress({ name: "b" });
      await tui.waitForFrameToExclude("Connect Gloom Cloud");
    };
    try {
      expect(await countsFor(async () => {
        await showSetup("research");
        await connect();
        for (let press = 0; press < 2; press += 1) {
          await browserSignIn();
          await tui.clickFrameText("Back");
        }
        await tui.waitForFrameToContain("Connect Gloom Cloud");
        await tui.clickFrameText("Back");
        await connect();
        await tui.waitForFrameToContain("Connect Gloom Cloud");
      })).toEqual({ [signup]: 2, [browser]: 1 });

      // Its one form carries an email that has an account over to log-in.
      expect(await countsFor(async () => {
        spyOn(apiClient, "signUp").mockRejectedValue(new Error("User already exists USER_ALREADY_EXISTS"));
        await showSetup("account");
        await tui.waitForFrameToContain("Connect Gloom Cloud");
        for (const text of [EMAIL, PASSWORD]) {
          await fieldFocused();
          await paste(text);
          await tui.clickFrameText("Continue");
        }
        await tui.waitForFrameToContain("Enter the password for this account.");
      })).toEqual({ [signup]: 1, [submit]: 1, [login]: 1 });

      // The step shows only once it is saved, when the press that asked for it is over.
      expect(await countsFor(async () => {
        await showSetup("research");
        const landing: Array<() => void> = held = [];
        await runAutomated(connect);
        for (let wait = 0; wait < 40 && landing.length === 0; wait += 1) await settleFrame(tui.setup());
        held = null;
        await act(async () => { for (const apply of landing) apply(); });
        await browserSignIn();
      })).toEqual({});

      const signedIn = spyOn(apiClient, "isSignedIn").mockReturnValue(true);
      try {
        expect(await countsFor(async () => {
          await showSetup("research");
          await connect();
          await tui.waitForFrameToContain("Signed in to Gloom Cloud");
        })).toEqual({});
      } finally {
        signedIn.mockRestore();
      }
    } finally {
      setSharedRegistryForTests(registryBefore);
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
