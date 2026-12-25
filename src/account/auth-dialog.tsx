/** Shared email/password auth dialog plus the request bridge that lets commands (which run outside the React tree) open it. */
import { useEffect, useRef, useState } from "react";
import { apiClient, type AuthUser, type CloudPricing, type PaidCloudPlan } from "../api-client";
import { createAuthDialogActivity } from "../api-client/research-activity";
import { DialogFrame } from "../components/ui/frame";
import { useAppLanguage } from "../i18n/react";
import { useDialog, type PromptContext } from "../ui/dialog";
import { clickOutsideWhileClean } from "../ui/dialog-stack";
import { Box, Span, Text, TextAttributes, useUiCapabilities } from "../ui";
import { Divider } from "../components/ui/display";
import { blendHex } from "../theme/color-utils";
import { useThemeColors } from "../theme/theme-context";
import { t, tf } from "../i18n";
import { formatCloudPrice, trialDaysOf, type CloudBillingInterval } from "./billing";
import { planPitch } from "./upgrade-pitch";
import { AuthForm, authFormTitle } from "./auth-form";
import type { AccountMode } from "./auth-model";
import { CloudVerificationPanel } from "./verification-panel";
import { ProviderSignIn, offersProviderSignIn, takeLogInDue } from "./provider-sign-in";
import { markHeardFromDue } from "./heard-from";
import { promptDeviceSignIn } from "./device-signin-dialog";
import { getCurrentPluginTarget } from "../plugins/current-target";
import { countAccountFormOpening } from "../telemetry/usage-counts";
import { logFailure } from "../utils/log-failure";

interface PlanPreview {
  plan: PaidCloudPlan;
  placement?: string;
  interval?: CloudBillingInterval;
}

function AuthDialog({
  initialMode,
  reason,
  offer,
  emailOnly,
  confirm,
  resolve,
  dismiss,
  onCleanChange,
  onAccount,
  onOpen,
  onModeChange,
  onSubmit,
  onRefused,
  onBrowserSignIn,
}: PromptContext<AuthUser | undefined> & {
  initialMode: AccountMode;
  reason?: string;
  offer?: PlanPreview;
  emailOnly?: boolean;
  /** Opens on the confirmation step for this signed-in account, with a fresh link on its way. */
  confirm?: AuthUser;
  /** Opens the sign-in that goes through the browser, where the app has one. */
  onBrowserSignIn?: () => Promise<AuthUser | undefined>;
  onCleanChange: (clean: boolean) => void;
  /** The account the form signed in or up, before its email is confirmed too. */
  onAccount: (user: AuthUser) => void;
  onOpen: () => void;
  onModeChange: (mode: AccountMode) => void;
  onSubmit: (mode: AccountMode) => void;
  onRefused: (mode: AccountMode, error: unknown) => void;
}) {
  useAppLanguage();
  const colors = useThemeColors();
  const { nativePaneChrome } = useUiCapabilities();
  const [mode, setMode] = useState<AccountMode>(initialMode);
  const [verifyingUser, setVerifyingUser] = useState<AuthUser | null>(confirm ?? null);
  const [typed, setTyped] = useState(false);
  useEffect(onOpen, [onOpen]);
  const [pricing, setPricing] = useState<CloudPricing | null>(null);
  useEffect(() => {
    if (!offer) return;
    let live = true;
    apiClient.getCloudPricing().then((prices) => { if (live) setPricing(prices); }, () => {
      // The same list-price fallback as the signed-in sheet.
    });
    return () => { live = false; };
  }, [offer]);
  // A click outside closes it only while it is clean: never with something typed, nor once the account
  // waits on its emailed code.
  useEffect(() => onCleanChange(!typed && !verifyingUser), [onCleanChange, typed, verifyingUser]);

  // The close button always closes it, so a mouse is never trapped in it.
  if (verifyingUser) return <DialogFrame title={tf("Confirm {email}", { email: verifyingUser.email })} onClose={dismiss}>
    <CloudVerificationPanel
      accountId={verifyingUser.id}
      onVerified={resolve}
      onContinueFree={() => offer || apiClient.getCurrentUser()?.id !== verifyingUser.id ? dismiss() : resolve(verifyingUser)}
      sendOnOpen={!!confirm}
    />
  </DialogFrame>;

  const plan = offer?.plan === "plus" && pricing && !pricing.plus ? "pro" : offer?.plan;
  const planName = plan === "plus" ? "Plus" : "Pro";
  const heading = plan ? planPitch(plan, offer?.placement) : "";
  const full = !!plan && nativePaneChrome;
  const price = plan ? formatCloudPrice(pricing, offer?.interval, plan, "long") : "";
  const trial = tf("{days} days free for eligible accounts", { days: trialDaysOf(pricing) });
  const card = t("Card required for trial.");
  const reading = { fontFamily: "var(--gloom-font-reading)", fontSize: "var(--gloom-type-body)", lineHeight: 1.5 };
  return (
    <DialogFrame
      title={plan ? tf("Gloom {plan}", { plan: planName }) : authFormTitle(mode)}
      titleColor={plan ? blendHex(colors.positive, colors.textBright, 0.45) : undefined}
      subtitle={plan ? (full ? undefined : `${heading}\n${price} · ${trial}\n${card}`) : reason}
      onClose={dismiss}
    >
      {full && (
        <Box flexDirection="column" data-gloom-role="plan-offer"
          style={{ gap: "var(--gloom-space-md)", marginBottom: "var(--gloom-space-md)" }}>
          <Text fg={colors.textBright} attributes={TextAttributes.BOLD} wrapText
            style={{ fontSize: "var(--gloom-type-title)", letterSpacing: "-0.05em", lineHeight: 1.2 }}>{heading}</Text>
          <Box flexDirection="column">
            <Text fg={colors.text} wrapText style={reading}>
              <Span fg={colors.textBright} attributes={TextAttributes.BOLD}>{price}</Span>{` · ${trial}`}
            </Text>
            <Text fg={colors.text} wrapText style={reading}>{card}</Text>
          </Box>
          <Divider height={0} />
          <Text fg={colors.text} wrapText style={reading}>
            {mode === "signup"
              ? tf("Confirm your email, then review {plan}.", { plan: planName })
              : tf("Log in to review {plan}.", { plan: planName })}
          </Text>
        </Box>
      )}
      <AuthForm
        reviewingPlan={plan}
        header={offersProviderSignIn(plan) && !(emailOnly && mode === "login") ? <ProviderSignIn mode={mode} /> : undefined}
        onBrowserSignIn={onBrowserSignIn && (async () => {
          const user = await onBrowserSignIn();
          if (user) resolve(user);
        })}
        initialMode={initialMode}
        onModeChange={(nextMode) => { setMode(nextMode); onModeChange(nextMode); }}
        onSubmit={onSubmit}
        onRefused={onRefused}
        onSignedIn={(user) => {
          onAccount(user);
          if (user.emailVerified) resolve(user);
          else setVerifyingUser(user);
        }}
        onEscape={dismiss}
        onTypedChange={setTyped}
      />
    </DialogFrame>
  );
}

export interface AuthDialogRequest {
  mode?: AccountMode;
  placement: string;
  /** What asked for it, under the title: the delayed mark says what is delayed and by how much. */
  reason?: string;
  offer?: PlanPreview;
  /** Return any follow-up work that should finish before the optional signup question. */
  onSignedIn?: (user: AuthUser) => void | Promise<void>;
  /** Leaves Google and GitHub out: the account has a password, so they would only refuse again. */
  emailOnly?: boolean;
  /** Set by `requestEmailConfirmation`: the dialog opens on this account's confirmation step. */
  confirm?: AuthUser;
}

const authDialogListeners = new Set<(request: AuthDialogRequest) => void>();
/** How many hosts show the dialog now; a request while one does is ignored. */
let openAuthDialogs = 0;

/** Returns false when no dialog host is mounted, so callers can fall back. */
export function requestAuthDialog(request: AuthDialogRequest): boolean {
  if (authDialogListeners.size === 0) return false;
  for (const listener of authDialogListeners) listener(request);
  return true;
}

/**
 * Opens the dialog on its confirmation step for the signed-in account whose
 * email is still unconfirmed, and sends it the link again: the address in the
 * title, and the terminal carries on by itself once the link is opened. False
 * when there is no such account or no dialog host, so the caller can fall back.
 */
export function requestEmailConfirmation(): boolean {
  const user = apiClient.getCurrentUser();
  if (!user || user.emailVerified) return false;
  return requestAuthDialog({ placement: "email-confirmation", confirm: user });
}

/** Whether the dialog is on screen, so a press that would only ask for it again can do nothing. */
export function isAuthDialogOpen(): boolean {
  return openAuthDialogs > 0;
}

/**
 * Whether the form offers the sign-in that goes through the browser (a link or a QR code, approved on a
 * page that also takes Google and GitHub). The browser app has those two buttons on the form itself.
 */
export function offersBrowserSignIn(target = getCurrentPluginTarget()): boolean {
  return target !== "web";
}

export function AuthDialogHost() {
  const dialog = useDialog();
  const openRef = useRef(false);

  useEffect(() => {
    const listener = (request: AuthDialogRequest) => {
      if (openRef.current) return;
      openRef.current = true;
      openAuthDialogs += 1;
      const { closeOnClickOutside, setClean } = clickOutsideWhileClean();
      const initialMode = request.mode ?? "login";
      let mode = initialMode;
      let opened = false;
      let submitted = false;
      let signedIn = false;
      const record = request.confirm ? undefined : createAuthDialogActivity(request.placement);
      // The confirmation step alone is no opening of the form.
      const countStep = request.confirm ? undefined : countAccountFormOpening();
      countStep?.(initialMode);
      const onOpen = () => {
        if (opened) return;
        opened = true;
        record?.("auth_dialog_opened", initialMode);
      };
      // Signed up, even when the dialog then closes before the email is confirmed.
      let account: AuthUser | null = null;
      void dialog
        .prompt<AuthUser | undefined>({
          closeOnClickOutside,
          content: (context: unknown) => (
            <AuthDialog
              {...(context as PromptContext<AuthUser | undefined>)}
              initialMode={initialMode}
              reason={request.reason}
              offer={request.offer}
              emailOnly={request.emailOnly}
              confirm={request.confirm}
              // Over the form, as the same request: cancelled, the form is still there.
              onBrowserSignIn={request.confirm || !offersBrowserSignIn() ? undefined : () => promptDeviceSignIn(dialog, countStep)}
              onCleanChange={setClean}
              onOpen={onOpen}
              onModeChange={(nextMode) => {
                mode = nextMode;
                countStep?.(nextMode);
              }}
              onSubmit={(attemptedMode) => {
                submitted = true;
                if (attemptedMode === "signup") countStep?.("submit");
                record?.("auth_dialog_submitted", attemptedMode);
              }}
              onRefused={(attemptedMode, error) => record?.("auth_dialog_refused", attemptedMode, error)}
              onAccount={(user) => {
                account = user;
              }}
            />
          ),
        })
        .then((user) => {
          signedIn = !!user;
          return user;
        })
        .finally(() => {
          openRef.current = false;
          openAuthDialogs -= 1;
          if (opened && !submitted && !signedIn) record?.("auth_dialog_closed_without_submit", mode);
        })
        .then(async (user) => {
          try {
            if (user) await request.onSignedIn?.(user);
          } finally {
            // The follow-up can open a plan picker or start a browser handoff.
            // The question host also waits for any remaining dialog to close.
            const entered = user ?? account;
            if (entered && apiClient.getCurrentUser()?.id === entered.id) markHeardFromDue(entered.id);
          }
        })
        .catch(logFailure("auth-dialog", "Account dialog failed"));
    };
    authDialogListeners.add(listener);
    // Back from Google or GitHub with nobody signed in: the form the press was made in, on Log in.
    const due = takeLogInDue();
    if (due && !apiClient.isSignedIn()) {
      listener(due === "refused"
        ? { mode: "login", placement: "provider-refused", reason: t("This email has a password. Log in with it, or reset it below."), emailOnly: true }
        : { mode: "login", placement: "provider-return" });
    }
    return () => {
      authDialogListeners.delete(listener);
    };
  }, [dialog]);

  return null;
}
