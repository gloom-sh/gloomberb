/**
 * Shared email/password auth logic for every sign-in surface (onboarding, auth dialog), kept out of
 * React so the transitions that gate a network call (validation, retry classification, username derivation) can be exercised without rendering.
 */
import { logFailure } from "../utils/log-failure";
import { apiClient, type AuthUser } from "../api-client";
import { identifyResearchUser } from "../api-client/research-activity";
import { t } from "../i18n";
import { wasUnanswered } from "../utils/network-failure";
import { accountFailureText } from "./failure-text";
import { accountSession as chatController } from "./session";

/** `signup` is the one email form that serves new and returning accounts (a duplicate email falls through to login). */
export type AccountSub = "signup" | "login" | "qr" | "signed-in";

export type AccountMode = "signup" | "login";

export interface AccountOutcome {
  mode: AccountMode;
  email: string;
}

type AccountErrorKind = "retry" | "switch-to-login";

export interface AccountSubmitError {
  message: string;
  kind: AccountErrorKind;
  /**
   * A password is what stands in the way: the email already has an account, or the password was refused.
   * An account made with Google or GitHub has none, so the form points it to the browser's sign-in.
   */
  passwordAsked?: true;
}

/** Server rule; keep in sync with the cloud sign-up endpoint. */
export const MIN_ACCOUNT_PASSWORD_LENGTH = 8;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;
const USERNAME_MIN_LENGTH = 3;
const USERNAME_MAX_LENGTH = 30;

export function validateAccountEmail(email: string): string | null {
  const trimmed = email.trim();
  if (!trimmed) return t("Enter your email address.");
  if (!EMAIL_PATTERN.test(trimmed)) return t("That email address doesn't look right.");
  return null;
}

export function validateAccountPassword(password: string, mode: AccountMode): string | null {
  if (!password) return t("Enter your password.");
  if (mode === "signup" && password.length < MIN_ACCOUNT_PASSWORD_LENGTH) {
    return t("Use at least 8 characters.");
  }
  return null;
}

/** Sign-up needs a username the caller never typed. */
export function deriveUsernameFromEmail(email: string, attempt = 0): string {
  const localPart = email.trim().toLowerCase().split("@")[0] ?? "";
  let base = localPart.replace(/[^a-z0-9_]+/g, "_").replace(/_{2,}/g, "_").replace(/^_+|_+$/g, "");
  if (!/^[a-z]/.test(base)) {
    base = `u${base}`;
  }
  const suffix = attempt > 0 ? String(attempt * 1000 + Math.floor(Math.random() * 1000)) : "";
  base = base.slice(0, USERNAME_MAX_LENGTH - suffix.length);
  const username = `${base}${suffix}`;
  return username.length >= USERNAME_MIN_LENGTH
    ? username
    : username.padEnd(USERNAME_MIN_LENGTH, "0");
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (typeof error === "string" && error.trim()) return error.trim();
  return "";
}

/** A taken username is our own derivation's fault, so it is worth one silent retry. */
export function isUsernameConflictError(error: unknown): boolean {
  const message = errorMessage(error);
  return /username/i.test(message) && /(taken|exists|use|unavailable|duplicate)/i.test(message);
}

/**
 * Where the form puts "Forgot password?", which only a login shows. The desktop and the web keep it in the
 * row of links under the action; a plan takes that place for its own way out, and the terminal has no such
 * row, so there it gets a row of its own.
 */
export function forgotPasswordPlacement({ mode, roomy, reviewingPlan }: {
  mode: AccountMode;
  /** The desktop and the web's look. */
  roomy: boolean;
  reviewingPlan: boolean;
}): "links-row" | "own-row" | null {
  if (mode !== "login") return null;
  return roomy && !reviewingPlan ? "links-row" : "own-row";
}

/**
 * Turns an auth failure into an inline message plus what enter should do next.
 * A duplicate email is the one case where retrying the same request is useless,
 * so it routes the user into the login form instead.
 */
export function classifyAccountError(error: unknown, mode: AccountMode): AccountSubmitError {
  // Asked before the words are read: they are the connection's.
  if (wasUnanswered(error)) return { message: accountFailureText(error, ""), kind: "retry" };
  const message = errorMessage(error);

  if (mode === "signup" && /already/i.test(message) && /(user|email|account)/i.test(message)) {
    return { message: t("That email already has an account."), kind: "switch-to-login", passwordAsked: true };
  }
  if (mode === "login" && /(invalid|incorrect|wrong)/i.test(message)) {
    return { message: t("Email or password is incorrect."), kind: "retry", passwordAsked: true };
  }
  if (message === "Another sign-in replaced this request.") {
    return { message: t("Another sign-in replaced this request."), kind: "retry" };
  }
  if (message === "Could not reach Gloom Cloud.") {
    return { message: t("Could not reach Gloom Cloud."), kind: "retry" };
  }

  return {
    message: message || (mode === "signup" ? t("Could not create your account.") : t("Could not sign you in.")),
    kind: "retry",
  };
}

/**
 * Runs the sign-up or sign-in sequence every surface shares: sign-up derives a
 * username the user never typed (retrying once when the derivation collides),
 * unverified accounts get a verification email, and the captured session is
 * handed to the chat controller so it reaches plugin persistence.
 */
export async function performEmailAuth(mode: AccountMode, email: string, password: string): Promise<AuthUser> {
  let user: AuthUser;
  if (mode === "signup") {
    try {
      const username = deriveUsernameFromEmail(email);
      user = await apiClient.signUp(email, username, username, password);
    } catch (error) {
      if (!isUsernameConflictError(error)) throw error;
      const retryUsername = deriveUsernameFromEmail(email, 1);
      user = await apiClient.signUp(email, retryUsername, retryUsername, password);
    }
  } else {
    user = await apiClient.signIn(email, password);
  }
  return finishAccountSignIn(user);
}

/**
 * What every sign-in does once the server said yes: the captured session goes
 * to the chat controller (and so to plugin persistence), an unverified account
 * gets its verification email, the visitor's attribution and experiment arms
 * join the account, and the session is refreshed.
 */
async function finishAccountSignIn(user: AuthUser): Promise<AuthUser> {
  if (apiClient.getCurrentUser()?.id !== user.id) throw new Error("Another sign-in replaced this request.");
  const sessionToken = apiClient.getSessionToken();
  if (sessionToken) {
    chatController.adoptSession(sessionToken, user);
  }
  if (!user.emailVerified) {
    await apiClient.sendVerification().catch(logFailure("account-auth", "Verification email request failed"));
  }
  if (apiClient.getSessionToken() !== sessionToken || apiClient.getCurrentUser()?.id !== user.id) {
    throw new Error("Another sign-in replaced this request.");
  }
  identifyResearchUser();
  await chatController.refreshSession().catch(logFailure("account-auth", "Session refresh after authentication failed"));
  return user;
}

/**
 * Changes the account's password. The service signs every other device out
 * and moves this one to a new session, whose cookie the API client takes
 * from the answer. That session goes to the session owner here, as a
 * sign-in's does, so a restart stays signed in. An answer that is an error
 * can still carry it (the password changed, but not every other device
 * could be signed out), and it is kept then too.
 */
export async function changeAccountPassword(currentPassword: string, newPassword: string): Promise<void> {
  const before = apiClient.getSessionToken();
  try {
    await apiClient.changePassword(currentPassword, newPassword);
  } finally {
    const after = apiClient.getSessionToken();
    const user = apiClient.getCurrentUser();
    if (after && after !== before && user) {
      chatController.adoptSession(after, user);
      await chatController.refreshSession().catch(logFailure("account-auth", "Session refresh after a password change failed"));
    }
  }
}

export interface AccountFormState {
  mode: AccountMode;
  email: string;
  password: string;
  fieldIdx: number;
}

export type AccountFieldAdvance =
  | { action: "invalid"; message: string }
  | { action: "next-field"; fieldIdx: number }
  | { action: "submit" };

/**
 * Decides what pressing enter inside the form does. Validation runs before the
 * field advances, so an invalid value can never reach the network call.
 */
export function advanceAccountField({ mode, email, password, fieldIdx }: AccountFormState): AccountFieldAdvance {
  if (fieldIdx <= 0) {
    const message = validateAccountEmail(email);
    return message ? { action: "invalid", message } : { action: "next-field", fieldIdx: 1 };
  }
  const message = validateAccountPassword(password, mode);
  return message ? { action: "invalid", message } : { action: "submit" };
}
