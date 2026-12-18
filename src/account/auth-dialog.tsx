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
import { ProviderSignIn, offersProviderSignIn } from "./provider-sign-in";
import { markHeardFromDue } from "./heard-from";

interface PlanPreview {
  plan: PaidCloudPlan;
  placement?: string;
  interval?: CloudBillingInterval;
}

function AuthDialog({
  initialMode,
  reason,
  offer,
  confirm,
  resolve,
  dismiss,
  onCleanChange,
  onAccount,
  onOpen,
  onModeChange,
  onSubmit,
  onRefused,
}: PromptContext<AuthUser | undefined> & {
  initialMode: AccountMode;
  reason?: string;
  offer?: PlanPreview;
  /** Opens on the confirmation step for this signed-in account, with a fresh link on its way. */
  confirm?: AuthUser;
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
  if (verifyingUser) return <DialogFrame title={`Confirm ${verifyingUser.email}`} onClose={dismiss}>
    <CloudVerificationPanel onVerified={resolve} onContinueFree={() => offer ? dismiss() : resolve(verifyingUser)} sendOnOpen={!!confirm} />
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
      title={plan ? `Gloom ${planName}` : authFormTitle(mode)}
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
        // A plan's sign-up goes on to its checkout, which a trip through a provider's page would drop.
        header={!plan && offersProviderSignIn() ? <ProviderSignIn mode={mode} /> : undefined}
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
  onSignedIn?: (user: AuthUser) => void;
  /** The sign-in goes on to a checkout: nothing else is asked before it. */
  checkout?: boolean;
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
      const record = request.confirm ? undefined : createAuthDialogActivity(request.placement);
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
              confirm={request.confirm}
              onCleanChange={setClean}
              onOpen={onOpen}
              onModeChange={(nextMode) => { mode = nextMode; }}
              onSubmit={(attemptedMode) => {
                submitted = true;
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
          if (user) request.onSignedIn?.(user);
          // Where it heard about Gloom, once the dialog and what follows it have closed.
          // An account that only came back to confirm its email was asked when it signed up.
          const signedIn = user ?? account;
          if (signedIn && !request.checkout && !request.confirm) markHeardFromDue(signedIn.id);
        })
        .finally(() => {
          openRef.current = false;
          openAuthDialogs -= 1;
          if (opened && !submitted) record?.("auth_dialog_closed_without_submit", mode);
        });
    };
    authDialogListeners.add(listener);
    return () => {
      authDialogListeners.delete(listener);
    };
  }, [dialog]);

  return null;
}
