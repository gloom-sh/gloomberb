/** Email/password auth form body, without any surrounding chrome. */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { apiClient, type AuthUser, type PaidCloudPlan } from "../api-client";
import { matchesKeyChord, parseKeyChord } from "../app/keybindings";
import { Button, Spinner, TextField } from "../components";
import { t, tf } from "../i18n";
import { useAppLanguage } from "../i18n/react";
import { colors } from "../theme/colors";
import { Box, Text, TextAttributes, useUiCapabilities, type InputRenderable } from "../ui";
import { useDialogKeyboard } from "../ui/dialog";
import { placeInputCaret } from "../ui/host";
import { fireAndForget } from "../utils/fire-and-forget";
import { isPlainKey } from "../utils/keyboard";
import { forgotPasswordPlacement, validateAccountEmail, type AccountMode } from "./auth-model";
import { useEmailAuthAttempt, type EmailAuthField } from "./email-auth-attempt";

/** The form's width in cells where nothing around it sets one; the desktop and the web narrow it to fit a phone. */
export const AUTH_FIELD_WIDTH = 42;

/** How tall the desktop and the web draw the form's main actions, the provider buttons over it included. */
export const AUTH_ACTION_HEIGHT = "calc(var(--gloom-type-title) + var(--gloom-space-xl))";

type ResetState = "idle" | "sending" | "sent";

/** The form's secondary actions. */
const SWITCH_MODE_KEY = "Ctrl+L";
const RESET_PASSWORD_KEY = "Ctrl+R";
const REVEAL_PASSWORD_KEY = "Ctrl+O";
/** The same chord as the sign-in gate's other way in. */
const BROWSER_SIGN_IN_KEY = "Ctrl+G";
const SWITCH_MODE_CHORD = parseKeyChord(SWITCH_MODE_KEY)!;
const RESET_PASSWORD_CHORD = parseKeyChord(RESET_PASSWORD_KEY)!;
const REVEAL_PASSWORD_CHORD = parseKeyChord(REVEAL_PASSWORD_KEY)!;
const BROWSER_SIGN_IN_CHORD = parseKeyChord(BROWSER_SIGN_IN_KEY)!;

export interface AuthFormProps {
  initialMode: AccountMode;
  /** Continues the form once the session exists and the form is still mounted. */
  onSignedIn?: (user: AuthUser) => void;
  /** Reports success even when the new session unmounts the form. */
  onSessionEstablished?: (user: AuthUser) => void;
  /** Omitted where the form cannot be abandoned, e.g. the sign-in gate. */
  onEscape?: () => void;
  /** Groups this form's keys with the surface that owns it. */
  shortcutScope?: string;
  /** Fires when the user flips between sign-up and log in, so the host can retitle. */
  onModeChange?: (mode: AccountMode) => void;
  onSubmit?: (mode: AccountMode) => void;
  onRefused?: (mode: AccountMode, error: unknown) => void;
  /** Another way in, above the fields, e.g. the browser's Google and GitHub buttons. */
  header?: ReactNode;
  /** Extra actions below the buttons, e.g. the gate's QR alternative. */
  footer?: ReactNode;
  /**
   * Opens the sign-in that goes through the browser over the form, where the app has one, and settles when
   * it closes. It is the way in for an account made with Google or GitHub, which has no password to type here.
   */
  onBrowserSignIn?: () => Promise<void>;
  reviewingPlan?: PaidCloudPlan;
  /** Whether anything is typed in it, so a dialog holding it closes on a stray click only while nothing would be lost. */
  onTypedChange?: (typed: boolean) => void;
}

export function AuthForm({
  initialMode,
  onSignedIn,
  onSessionEstablished,
  onEscape,
  shortcutScope,
  onModeChange,
  onSubmit,
  onRefused,
  header,
  footer,
  onBrowserSignIn,
  reviewingPlan,
  onTypedChange,
}: AuthFormProps) {
  useAppLanguage();
  // The desktop and the web size the column and let its rows fill it, as the kit's dialogs do.
  const { nativePaneChrome } = useUiCapabilities();
  const rowWidth = nativePaneChrome ? undefined : AUTH_FIELD_WIDTH;
  const [mode, setMode] = useState<AccountMode>(initialMode);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [activeField, setActiveField] = useState<EmailAuthField>("email");
  const [showPassword, setShowPassword] = useState(false);
  const [resetState, setResetState] = useState<ResetState>("idle");
  const typed = email !== "" || password !== "";
  useEffect(() => onTypedChange?.(typed), [onTypedChange, typed]);
  // The browser's sign-in is open over the form: what is typed now is for it, not for a field.
  const [inBrowser, setInBrowser] = useState(false);
  const emailInputRef = useRef<InputRenderable>(null);
  const passwordInputRef = useRef<InputRenderable>(null);
  const {
    submitting,
    validationError,
    submitError,
    setValidationError,
    setSubmitError,
    clearErrors,
    cancel,
    submit,
    submitField,
  } = useEmailAuthAttempt({
    mode,
    email,
    password,
    onFocusField: (field) => focusField(field),
    onSwitchToLogin: () => switchMode("login"),
    onAttemptStart: () => onSubmit?.(mode),
    onFailed: (_failure, attemptedMode, cause) => onRefused?.(attemptedMode, cause),
    onSessionEstablished,
    onSignedIn: (user) => onSignedIn?.(user),
  });

  /**
   * Moves the keyboard to a field, also when it is the current one already: a press on a button or a link
   * takes the browser's focus off it without changing which field that is.
   */
  const focusField = useCallback((field: EmailAuthField) => {
    setActiveField(field);
    if (!submitting) (field === "email" ? emailInputRef : passwordInputRef).current?.focus?.();
  }, [submitting]);

  /** The press takes the keyboard off the field, and Chromium then moves its caret to the start as the type changes. */
  const pressReveal = () => {
    const input = passwordInputRef.current;
    const caret = input?.cursorOffset;
    focusField("password");
    setShowPassword((current) => !current);
    if (input && caret !== undefined) placeInputCaret(input, caret);
  };

  const switchMode = useCallback((nextMode: AccountMode) => {
    cancel();
    setMode(nextMode);
    setPassword("");
    setShowPassword(false);
    setResetState("idle");
    focusField(email.trim() ? "password" : "email");
    onModeChange?.(nextMode);
  }, [cancel, email, focusField, onModeChange]);

  /** Hands over to the browser's sign-in. Cancelled there, the form is back with its email, to type the password again. */
  const signInWithBrowser = useCallback(() => {
    if (!onBrowserSignIn) return;
    cancel();
    setPassword("");
    setShowPassword(false);
    setResetState("idle");
    setActiveField(email.trim() ? "password" : "email");
    setInBrowser(true);
    fireAndForget(onBrowserSignIn().finally(() => setInBrowser(false)), "auth-form.browser-sign-in");
  }, [cancel, email, onBrowserSignIn]);

  const requestReset = useCallback(() => {
    if (submitting || resetState === "sending") return;
    const trimmedEmail = email.trim();
    const emailError = validateAccountEmail(trimmedEmail);
    if (emailError) {
      focusField("email");
      setValidationError(emailError);
      return;
    }
    setResetState("sending");
    clearErrors();
    void apiClient.requestPasswordReset(trimmedEmail)
      .then(() => setResetState("sent"))
      .catch(() => {
        setResetState("idle");
        setSubmitError({ message: t("Could not send the reset email."), kind: "retry" });
      });
  }, [clearErrors, email, focusField, resetState, setSubmitError, setValidationError, submitting]);

  useDialogKeyboard((event) => {
    if (event.name === "escape") {
      if (!onEscape) return;
      event.stopPropagation?.();
      onEscape();
      return;
    }
    const consume = () => {
      event.preventDefault?.();
      event.stopPropagation?.();
    };
    if (matchesKeyChord(SWITCH_MODE_CHORD, event)) {
      consume();
      if (!submitting) switchMode(mode === "login" ? "signup" : "login");
      return;
    }
    if (matchesKeyChord(RESET_PASSWORD_CHORD, event) && mode === "login") {
      consume();
      requestReset();
      return;
    }
    if (matchesKeyChord(REVEAL_PASSWORD_CHORD, event)) {
      consume();
      setShowPassword((current) => !current);
      return;
    }
    if (onBrowserSignIn && matchesKeyChord(BROWSER_SIGN_IN_CHORD, event)) {
      consume();
      if (!submitting) signInWithBrowser();
      return;
    }
    const shiftTab = event.name === "tab" && event.shift && !event.ctrl && !event.alt && !event.meta && !event.super;
    const forward = isPlainKey(event, "tab") || (!event.targetEditable && isPlainKey(event, "down", "j"));
    const backward = shiftTab || (!event.targetEditable && isPlainKey(event, "up", "k"));
    if (forward || backward) {
      consume();
      focusField(forward ? "password" : "email");
    }
  }, {
    allowEditable: true,
    scope: shortcutScope,
    phase: shortcutScope ? "before" : undefined,
  });

  const switchToLogin = submitError?.kind === "switch-to-login";
  const error = validationError ?? submitError?.message ?? null;

  // The desktop and the web draw one form wherever it shows, with a plan over it or not: fields that carry
  // their own label, the action under them, the other ways on as plain links below.
  const roomy = nativePaneChrome;
  const reveal = (
    <Button
      stopPropagation
      label={showPassword ? t("Hide password") : t("Show password")}
      displayLabel={showPassword ? t("hide") : t("show")}
      variant="plain"
      compact
      height={roomy ? 2 : 1}
      shortcut={roomy ? undefined : REVEAL_PASSWORD_KEY}
      onPress={pressReveal}
    />
  );
  const switchAction = (
    <Button stopPropagation
      label={switchToLogin || mode === "signup" ? t("Log in instead") : t("Sign up instead")}
      variant={roomy ? "plain" : "ghost"}
      flush={roomy}
      disabled={submitting}
      shortcut={roomy ? undefined : SWITCH_MODE_KEY}
      onPress={() => switchMode(mode === "login" ? "signup" : "login")}
    />
  );
  const submitAction = (
    <Button stopPropagation
      label={mode === "login" ? t("Log In") : reviewingPlan ? t("Create account & continue") : t("Create Account")}
      variant="primary"
      height={roomy ? AUTH_ACTION_HEIGHT : 1}
      disabled={submitting}
      onPress={submit}
    />
  );
  const stayFree = reviewingPlan && onEscape && (
    <Button label={reviewingPlan === "plus" ? t("Keep delayed quotes") : t("Back to research")}
      variant="plain" flush={roomy} stopPropagation onPress={onEscape} />
  );
  const forgotPlacement = forgotPasswordPlacement({ mode, roomy: !!roomy, reviewingPlan: !!reviewingPlan });
  const forgotAction = forgotPlacement && (
    <Button stopPropagation
      label={t("Forgot password?")}
      variant="plain"
      flush={roomy}
      disabled={submitting || resetState === "sending"}
      shortcut={roomy ? undefined : RESET_PASSWORD_KEY}
      onPress={requestReset}
    />
  );
  // A password it does not have is what an account made with Google or GitHub gets asked for here.
  const browserHint = onBrowserSignIn && !validationError && submitError?.passwordAsked;
  const browserAction = onBrowserSignIn && (
    <Button stopPropagation
      label={mode === "signup" && !browserHint ? t("Sign up with the browser instead") : t("Sign in with the browser instead")}
      variant={roomy ? "plain" : "ghost"}
      flush={roomy}
      disabled={submitting}
      shortcut={roomy ? undefined : BROWSER_SIGN_IN_KEY}
      onPress={signInWithBrowser}
    />
  );

  return (
    <Box flexDirection="column" gap={1}
      // Whatever holds the form sets its width from this mark, so the dialog is one width with a plan over it or not.
      data-gloom-role={roomy ? "account-form" : undefined}
      style={roomy ? { gap: "var(--gloom-space-md)" } : undefined}>
      {header}
      <TextField
        label={roomy ? undefined : t("Email")}
        accessibleLabel={t("Email")}
        value={email}
        placeholder={roomy ? t("Email") : "email@example.com"}
        size={roomy ? "large" : undefined}
        inputRef={emailInputRef}
        focused={activeField === "email" && !submitting && !inBrowser}
        width={rowWidth}
        type="email"
        autoComplete="email"
        onMouseDown={() => setActiveField("email")}
        onChange={(value) => {
          setEmail(value);
          setResetState("idle");
          clearErrors();
        }}
        onSubmit={() => submitField(activeField)}
      />
      <Box flexDirection="column">
        {!roomy && <Box height={1} width={rowWidth} flexDirection="row" justifyContent="space-between">
          <Text
            fg={activeField === "password" ? colors.textBright : colors.textDim}
            attributes={activeField === "password" ? TextAttributes.BOLD : 0}
          >
            {t("Password")}
          </Text>
          {reveal}
        </Box>}
        <TextField
          size={roomy ? "large" : undefined}
          accessibleLabel={t("Password")}
          trailing={roomy && (password || showPassword || mode === "login"
            ? reveal : <Text fg={colors.text}>{t("8+ characters")}</Text>)}
          inputRef={passwordInputRef}
          value={password}
          placeholder={roomy ? t("Password") : mode === "signup" ? t("At least 8 characters") : t("Your password")}
          focused={activeField === "password" && !submitting && !inBrowser}
          width={rowWidth}
          type={showPassword ? "text" : "password"}
          autoComplete={mode === "signup" ? "new-password" : "current-password"}
          onMouseDown={() => setActiveField("password")}
          onChange={(value) => {
            setPassword(value);
            clearErrors();
          }}
          onSubmit={() => submitField(activeField)}
        />
      </Box>
      {(!roomy || submitting || resetState !== "idle" || error) && <Box flexDirection="column" minHeight={roomy ? 1 : 2} width={rowWidth}>
        {submitting ? (
          <Spinner label={mode === "signup" ? t("Creating your account...") : t("Signing you in...")} />
        ) : resetState === "sending" ? (
          <Spinner label={t("Sending reset link...")} />
        ) : error ? (
          <>
            <Text fg={colors.negative} wrapText>{error}</Text>
            {switchToLogin ? <Text fg={colors.textMuted} wrapText>{t("Press enter to log in with this email.")}</Text> : null}
            {browserHint ? <Text fg={colors.textMuted} wrapText>{t("Signed up with Google or GitHub? Sign in with the browser.")}</Text> : null}
          </>
        ) : resetState === "sent" ? (
          <Text fg={colors.positive} wrapText>
            {tf("Reset link sent to {email}. Check your inbox.", { email: email.trim() })}
          </Text>
        ) : mode === "signup" ? (
          <Text fg={colors.textMuted} wrapText>{reviewingPlan ? t("Confirm your email, then review the plan.") : t("We'll email you a verification link.")}</Text>
        ) : null}
      </Box>}
      {roomy || reviewingPlan ? (
        <>
          <Box flexDirection="column" style={roomy ? { fontSize: "var(--gloom-type-body)" } : undefined}>
            {submitAction}
          </Box>
          <Box flexDirection="row" width={rowWidth} justifyContent="space-between" flexWrap="wrap">
            {switchAction}
            {/* A plan keeps its way out here; without one the lost password takes the place. */}
            {reviewingPlan ? stayFree : forgotPlacement === "links-row" ? forgotAction : null}
          </Box>
        </>
      ) : (
        <Box flexDirection="row" justifyContent="space-between" width={rowWidth}>
          {switchAction}
          {submitAction}
        </Box>
      )}
      {forgotPlacement === "own-row" && (
        <Box flexDirection="row" width={rowWidth}>
          {forgotAction}
        </Box>
      )}
      {browserAction && (
        <Box flexDirection="row" width={rowWidth}>
          {browserAction}
        </Box>
      )}
      {footer}
    </Box>
  );
}

/** Title for the surface hosting the form, so the dialog and gate agree. */
export function authFormTitle(mode: AccountMode): string {
  return mode === "login"
    ? t("Log in to Gloom Cloud")
    : t("Create your free Gloom Cloud account");
}
