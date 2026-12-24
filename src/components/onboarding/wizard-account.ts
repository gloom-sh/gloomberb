import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { apiClient } from "../../api-client";
import { countAccountFormOpening } from "../../telemetry/usage-counts";
import { debugLog } from "../../utils/debug-log";
import {
  type AccountMode,
  type AccountOutcome,
  type AccountSub,
  type AccountSubmitError,
} from "../../account/auth-model";
import { useEmailAuthAttempt } from "../../account/email-auth-attempt";
import { markHeardFromDue } from "../../account/heard-from";

const onboardingLog = debugLog.createLogger("onboarding");

export interface OnboardingAccountState {
  accountSub: AccountSub;
  accountEmail: string;
  accountPassword: string;
  accountFieldIdx: number;
  /** Goes up when a press leaves the keyboard to a field, which may be the current one already. */
  accountFieldRequest: number;
  accountSubmitting: boolean;
  accountSubmitError: AccountSubmitError | null;
  accountValidationError: string | null;
  accountOutcome: AccountOutcome | null;
  setAccountEmail: (value: string) => void;
  setAccountPassword: (value: string) => void;
  focusAccountField: (index: 0 | 1) => void;
  beginAccountMode: (mode: AccountMode) => void;
  beginQrSignIn: () => void;
  completeQrSignIn: (email: string) => void;
  returnToAccountForm: () => void;
  switchToAccountLogin: () => void;
  submitAccountField: () => void;
  syncExistingAccountSession: () => void;
}

/** Owns the account step's sub-state machine; the email attempt itself is the one the cloud auth form runs. */
export function useOnboardingAccount({
  shown,
  automatedRef,
  nextStep,
  setEditingField,
}: {
  /** The account step is on screen: a refusal that arrives after it was left takes no keyboard. */
  shown: boolean;
  /** Whether automation, not the user, asked for the step on screen. */
  automatedRef: RefObject<boolean>;
  nextStep: () => void;
  setEditingField: (editing: boolean) => void;
}): OnboardingAccountState {
  // The text input re-emits its value on enter, so compare before clearing an
  // error the same keypress just produced.
  const emailRef = useRef("");
  const passwordRef = useRef("");
  const [accountSub, setAccountSub] = useState<AccountSub>("signup");
  const [accountEmail, setAccountEmailValue] = useState("");
  const [accountPassword, setAccountPasswordValue] = useState("");
  const [accountFieldIdx, setAccountFieldIdx] = useState(0);
  const [accountFieldRequest, setAccountFieldRequest] = useState(0);
  const [accountOutcome, setAccountOutcome] = useState<AccountOutcome | null>(null);

  /** Counts this showing of the step; null while it is off screen, and for someone already signed in, who gets no form. */
  const countStepRef = useRef<ReturnType<typeof countAccountFormOpening> | null>(null);
  const showSub = useCallback((sub: AccountMode | "qr") => {
    setAccountSub(sub);
    countStepRef.current?.(sub === "qr" ? "browser" : sub);
  }, []);
  useEffect(() => {
    if (!shown) {
      countStepRef.current = null;
    } else if (!countStepRef.current && accountSub !== "signed-in" && !apiClient.isSignedIn()) {
      countStepRef.current = countAccountFormOpening(automatedRef.current);
      countStepRef.current(accountSub === "qr" ? "browser" : accountSub);
    }
  }, [shown]);

  const auth = useEmailAuthAttempt({
    mode: accountSub === "login" ? "login" : "signup",
    email: accountEmail,
    password: accountPassword,
    // One form serves new and returning accounts.
    loginOnDuplicateEmail: true,
    onFocusField: (field) => {
      setAccountFieldIdx(field === "email" ? 0 : 1);
      setAccountFieldRequest((count) => count + 1);
      setEditingField(true);
    },
    onSwitchToLogin: () => switchToAccountLogin(),
    onAttemptStart: () => {
      setEditingField(false);
      if (accountSub === "signup") countStepRef.current?.("submit");
    },
    onSignedIn: (user, outcome) => {
      onboardingLog.info("Onboarding account step completed", { mode: outcome.mode });
      // Asked where it heard about Gloom once setup closes, never inside it.
      markHeardFromDue(user.id);
      resetAccountPassword();
      setAccountOutcome(outcome);
      setAccountSub("signed-in");
      nextStep();
    },
    onFailed: (error, mode, cause) => {
      onboardingLog.error("Onboarding account step failed", { mode, error: cause instanceof Error ? cause.message : error.message });
      if (shown) setEditingField(true);
    },
  });
  const { cancel, clearErrors, submitField } = auth;

  const setAccountEmail = useCallback((value: string) => {
    if (emailRef.current === value) return;
    emailRef.current = value;
    setAccountEmailValue(value);
    clearErrors();
  }, [clearErrors]);

  const setAccountPassword = useCallback((value: string) => {
    if (passwordRef.current === value) return;
    passwordRef.current = value;
    setAccountPasswordValue(value);
    clearErrors();
  }, [clearErrors]);

  const resetAccountPassword = useCallback(() => {
    passwordRef.current = "";
    setAccountPasswordValue("");
  }, []);

  const beginAccountMode = useCallback((mode: AccountMode) => {
    cancel();
    setAccountFieldIdx(0);
    showSub(mode);
    setEditingField(true);
  }, [cancel, setEditingField, showSub]);

  const focusAccountField = useCallback((index: 0 | 1) => {
    clearErrors();
    setAccountFieldIdx(index);
    setEditingField(true);
  }, [clearErrors, setEditingField]);

  const beginQrSignIn = useCallback(() => {
    cancel();
    showSub("qr");
    setEditingField(false);
  }, [cancel, setEditingField, showSub]);

  // The QR panel owns the network flow; this only records the outcome and
  // advances once the mobile app has approved the session.
  const completeQrSignIn = useCallback((email: string) => {
    cancel();
    resetAccountPassword();
    onboardingLog.info("Onboarding account step completed", { mode: "qr" });
    const accountId = apiClient.getCurrentUser()?.id;
    if (accountId) markHeardFromDue(accountId);
    setAccountOutcome({ mode: "login", email });
    setAccountSub("signed-in");
    nextStep();
  }, [cancel, nextStep, resetAccountPassword]);

  /** Back to the email form from QR or the login fall-through, ready to type. */
  const returnToAccountForm = useCallback(() => {
    cancel();
    setAccountFieldIdx(0);
    showSub("signup");
    setEditingField(true);
  }, [cancel, setEditingField, showSub]);

  const switchToAccountLogin = useCallback(() => {
    cancel();
    resetAccountPassword();
    setAccountFieldIdx(1);
    showSub("login");
    setEditingField(true);
  }, [cancel, resetAccountPassword, setEditingField, showSub]);

  const submitAccountField = useCallback(() => {
    if (accountSub !== "signup" && accountSub !== "login") return;
    submitField(accountFieldIdx > 0 ? "password" : "email");
  }, [accountFieldIdx, accountSub, submitField]);

  const syncExistingAccountSession = useCallback(() => {
    if (accountSub === "signed-in" || !apiClient.isSignedIn()) return;
    const user = apiClient.getCurrentUser();
    setAccountOutcome((current) => current ?? {
      mode: "login",
      email: user?.email?.trim() || user?.username?.trim() || "",
    });
    setAccountSub("signed-in");
  }, [accountSub]);

  return {
    accountSub,
    accountEmail,
    accountPassword,
    accountFieldIdx,
    accountFieldRequest,
    accountSubmitting: auth.submitting,
    accountSubmitError: auth.submitError,
    accountValidationError: auth.validationError,
    accountOutcome,
    setAccountEmail,
    setAccountPassword,
    focusAccountField,
    beginAccountMode,
    beginQrSignIn,
    completeQrSignIn,
    returnToAccountForm,
    switchToAccountLogin,
    submitAccountField,
    syncExistingAccountSession,
  };
}
