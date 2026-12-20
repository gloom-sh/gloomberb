import { describe, expect, mock, spyOn, test } from "bun:test";
import { act, createElement, useEffect } from "react";
import { apiClient, type AuthUser } from "../api-client";
import { ApiRequestError, parseApiErrorCode } from "../api-client/errors";
import { ANONYMOUS_ID_STORAGE_KEY, createAuthDialogActivity, initializeDesktopResearchActivity } from "../api-client/research-activity";
import { getCurrentPluginTarget, setCurrentPluginTarget } from "../plugins/current-target";
import { createOpenTuiTestHarness } from "../renderers/opentui/test-utils";
import { allowTelemetryInTests } from "../test-support/telemetry-guard";
import { AuthDialogHost, isAuthDialogOpen, offersBrowserSignIn, requestAuthDialog, requestEmailConfirmation } from "./auth-dialog";
import { heardFromDueAccount, takeHeardFromDue } from "./heard-from";
import {
  advanceAccountField,
  classifyAccountError,
  deriveUsernameFromEmail,
  isUsernameConflictError,
} from "./auth-model";
import { useEmailAuthAttempt } from "./email-auth-attempt";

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

  test("an established session can be reported after the email form unmounts", async () => {
    const response = Promise.withResolvers<AuthUser>();
    const signup = spyOn(apiClient, "signUp").mockReturnValue(response.promise);
    const user = spyOn(apiClient, "getCurrentUser").mockReturnValue(null);
    const refresh = spyOn(apiClient, "getSession").mockResolvedValue(verified);
    const mounted = Promise.withResolvers<() => void>();
    const onSessionEstablished = mock((_user: AuthUser) => {});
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
      await tui.destroy();
      await act(async () => { response.resolve(verified); });
      expect(onSessionEstablished).toHaveBeenCalledWith(verified);
      expect(onSignedIn).not.toHaveBeenCalled();
    } finally {
      response.resolve(verified);
      refresh.mockRestore();
      user.mockRestore();
      signup.mockRestore();
      await tui.destroy();
    }
  });

  test("an upgrade continuation has priority, and a different account cannot inherit its question", async () => {
    const user = spyOn(apiClient, "getCurrentUser").mockReturnValue(verified);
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
      user.mockReturnValue({ ...verified, id: "different-account" });
      await act(async () => { flow.resolve(); });
      expect(heardFromDueAccount()).not.toBe(verified.id);
    } finally {
      flow.resolve();
      user.mockRestore();
      signup.mockRestore();
      await tui.destroy();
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

describe("the account form's way in through the browser", () => {
  const tui = createOpenTuiTestHarness();

  test("the terminal offers it, points an account without a password to it and hands the request over", async () => {
    const { setup, root } = await tui.createRoot();
    await act(async () => { root.render(createElement(AuthDialogHost)); });
    const signup = spyOn(apiClient, "signUp").mockRejectedValue(new Error("User already exists USER_ALREADY_EXISTS"));
    const start = spyOn(apiClient, "startDeviceSignIn").mockReturnValue(new Promise(() => {}));
    try {
      await act(async () => { expect(requestAuthDialog({ mode: "signup", placement: "command-bar" })).toBe(true); });
      const form = await tui.waitForFrameToContain("Sign in with the browser instead");
      // Google and GitHub are the browser app's buttons.
      expect(form).not.toContain("Continue with Google");
      expect(form).not.toContain("Signed up with Google or GitHub?");

      await act(async () => { await setup.mockInput.typeText("fixture@example.invalid"); });
      await tui.emitKeypress({ name: "tab" });
      await act(async () => { await setup.mockInput.typeText("fixture-password"); });
      await tui.clickFrameText("Create Account");
      await tui.waitForFrameToContain("That email already has an account.");
      await tui.waitForFrameToContain("Signed up with Google or GitHub?");

      await tui.emitKeypress({ name: "g", ctrl: true });
      await tui.waitForFrameToContain("Continue in your browser or scan the code.");
      expect(start).toHaveBeenCalledTimes(1);
      // One request from the first form to the end of the browser's sign-in.
      expect(isAuthDialogOpen()).toBe(true);
      await tui.emitKeypress({ name: "escape" });
      expect(isAuthDialogOpen()).toBe(false);
    } finally {
      start.mockRestore();
      signup.mockRestore();
      await tui.destroy();
    }
  });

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
      expect(form).not.toContain("Sign in with the browser instead");
      await tui.emitKeypress({ name: "escape" });
      expect(isAuthDialogOpen()).toBe(false);
    } finally {
      setCurrentPluginTarget(previousTarget);
      await tui.destroy();
    }
  });
});
