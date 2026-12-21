/** The account gates panes share. */
import { useEffect, useId, useSyncExternalStore } from "react";
import { Box, Text, useUiCapabilities } from "../../../ui";
import { Button, EmptyState, PaneStatusBody, usePaneMenuItems } from "../../../components";
import { NATIVE_STATE_INSET } from "../../../components/ui/status";
import { usePluginAppActions } from "../../runtime";
import { colors } from "../../../theme/colors";
import { t, tf } from "../../../i18n";
import { useCloudPlanAction, useCloudUpgradeAction, type InlineAuthActionsProps, type ProWallProps, type SignInWallProps } from "../../cloud-ui";
import { requestAuthDialog, requestEmailConfirmation } from "../../../account/auth-dialog";
import type { AccountMode } from "../../../account/auth-model";
import { apiClient } from "../../../api-client";
import { recordWallCtaClicked, recordWallViewed } from "../../../api-client/research-activity";
import { usePaneVisible } from "../../../state/app/activity";
import { useLockWall } from "./lock-wall";
import { useCloudPromptsActive } from "../../cloud-prompts";

function openAuth(
  openCommandBar: (query?: string) => void,
  mode: AccountMode,
  placement: string,
) {
  if (!requestAuthDialog({ mode, placement })) {
    openCommandBar(mode === "login" ? "Log In" : "Sign Up");
  }
}

const RESEND_VERIFICATION = "Resend Verification Email";

/**
 * What every "Resend Verification Email" button does: sends the link and opens the confirmation
 * dialog, which names the address and carries on once the link is opened.
 */
function resendVerification(openCommandBar: (query?: string) => void) {
  if (!requestEmailConfirmation()) openCommandBar(RESEND_VERIFICATION);
}

/** The account actions as buttons: Sign up free and Log in, or the resend for an unconfirmed address. */
function AuthButtons({ showSignup, needsVerification, onAuth, onResend, stopPropagation = false }: {
  showSignup: boolean;
  needsVerification: boolean;
  onAuth: (mode: AccountMode) => void;
  onResend: () => void;
  /** Inside a surface with its own pointer handling (the chat), a press stays on the button. */
  stopPropagation?: boolean;
}) {
  if (needsVerification) return <Button label={t(RESEND_VERIFICATION)} stopPropagation={stopPropagation} onPress={onResend} />;
  return (
    <>
      {showSignup && <Button label={t("Sign up free")} variant="primary" stopPropagation={stopPropagation} onPress={() => onAuth("signup")} />}
      <Button label={t("Log in")} variant={showSignup ? "secondary" : "primary"} stopPropagation={stopPropagation} onPress={() => onAuth("login")} />
    </>
  );
}

export function CloudInlineAuthActions({ showSignup = true, needsVerification = false, variant = "buttons", placement = "inline-auth" }: InlineAuthActionsProps) {
  const cloudPrompts = useCloudPromptsActive();
  const { openCommandBar } = usePluginAppActions();
  const authenticate = (mode: AccountMode) => openAuth(openCommandBar, mode, placement);
  const logIn = () => authenticate("login");
  const signUp = () => authenticate("signup");
  const resend = () => resendVerification(openCommandBar);
  // Inside a pane (the chat composer) the pane menu lists them, so they need
  // no mouse; the status bar copy has the Log In command instead.
  usePaneMenuItems(`inline-auth:${useId()}`, () => {
    if (!cloudPrompts) return null;
    return needsVerification
      ? [{ id: "resend-verification", label: t(RESEND_VERIFICATION), onSelect: resend }]
      : [
        ...(showSignup ? [{ id: "sign-up", label: t("Sign up free"), onSelect: signUp }] : []),
        { id: "log-in", label: t("Log in"), onSelect: logIn },
      ];
  }, [cloudPrompts, openCommandBar, needsVerification, showSignup, placement]);
  if (!cloudPrompts) return null;
  if (variant === "plain") {
    return (
      <Box flexDirection="row">
        {showSignup && <>
          <Button label={t("Sign up free")} variant="plain" compact stopPropagation onPress={signUp} />
          <Text fg={colors.textDim}> / </Text>
        </>}
        <Button label={t("Log in")} variant="plain" compact stopPropagation onPress={logIn} />
      </Box>
    );
  }
  // The row a wall's actions sit in (EmptyState), wrapping in a narrow pane.
  return (
    <Box flexDirection="row" flexWrap="wrap" gap={1}>
      <AuthButtons showSignup={showSignup} needsVerification={needsVerification} onAuth={authenticate} onResend={resend} stopPropagation />
    </Box>
  );
}

/**
 * What stands in for a wall while its lock asks its routes, and for good when
 * no plan reads anything for the ticker: the pane's loading state, then the
 * one sentence, with nothing to sign up for or buy.
 */
function LockState({ none }: { none?: string }) {
  return none ? <PaneStatusBody empty emptyTitle={none} /> : <PaneStatusBody loading align="center" />;
}

const subscribeWallUser = (listener: () => void) => apiClient.subscribeCurrentUser(listener);
const getWallUserId = () => apiClient.getCurrentUser()?.id;

export function useWallView(placement: string, rendered: boolean): void {
  const visible = usePaneVisible();
  const userId = useSyncExternalStore(subscribeWallUser, getWallUserId, getWallUserId);
  useEffect(() => {
    if (rendered && visible && userId === getWallUserId()) recordWallViewed(placement);
  }, [placement, rendered, visible, userId]);
}

/** The account wall for a pane body that cannot render until the account is right. */
export function CloudSignInWall({ placement, action, needsVerification = false, pro = false, hint: paneHint, lock, symbol, exchange }: SignInWallProps) {
  const cloudPrompts = useCloudPromptsActive();
  const { openCommandBar } = usePluginAppActions();
  const { nativePaneChrome } = useUiCapabilities();
  const review = useCloudUpgradeAction(placement);
  const reviewResearch = placement === "calls-signin" || placement === "calls-transcript-signin" || placement === "flow-signin";
  const offer = useLockWall(cloudPrompts ? lock : undefined, "sign-in", symbol, exchange);
  useWallView(placement, cloudPrompts && !offer.pending && !offer.none);
  if (!cloudPrompts) {
    return (
      <PaneStatusBody
        empty
        emptyTitle={t("Gloom Cloud is disabled.")}
        emptyMessage={t("Enable the Gloom Cloud plugin to sign in.")}
      />
    );
  }
  if (offer.pending || offer.none) return <LockState none={offer.none} />;
  const hint = [paneHint && t(paneHint), offer.free].filter(Boolean).join(" ") || undefined;
  const title = needsVerification
    ? tf("Verify your email to {action}.", { action: t(action) })
    : pro ? tf("Gloom Cloud Pro: Sign in to {action}.", { action: t(action) })
      : tf("Sign in to {action}.", { action: t(action) });
  const authenticate = (mode: AccountMode) => {
    recordWallCtaClicked(placement, mode);
    openAuth(openCommandBar, mode, placement);
  };

  return (
    <Box flexDirection="column" paddingX={1} paddingY={1} data-gloom-ui="sign-in-wall"
      data-gloom-sign-in={needsVerification ? "verify-email" : pro ? "pro" : "free"} style={nativePaneChrome ? NATIVE_STATE_INSET : undefined}>
      <EmptyState
        title={title}
        hint={hint}
        actions={reviewResearch && !needsVerification ? (
          <>
            <Button label={t("Review Pro")} variant="primary" onPress={() => {
              recordWallCtaClicked(placement, "signup");
              return review();
            }} />
            <Button label={t("Log in")} variant="secondary" onPress={() => authenticate("login")} />
          </>
        ) : (
          <AuthButtons
            showSignup
            needsVerification={needsVerification}
            onAuth={authenticate}
            onResend={() => resendVerification(openCommandBar)}
          />
        )}
      />
    </Box>
  );
}

/** The upgrade wall for a pane body that needs Pro; Manage account covers a plan the account already has. */
export function CloudProWall({ placement, title, message, lock, symbol, exchange }: ProWallProps) {
  const cloudPrompts = useCloudPromptsActive();
  const openUpgrade = useCloudUpgradeAction(placement);
  const openPlan = useCloudPlanAction();
  const offer = useLockWall(cloudPrompts ? lock : undefined, "pro", symbol, exchange);
  useWallView(placement, cloudPrompts && !offer.pending && !offer.none);
  if (!cloudPrompts) {
    return (
      <PaneStatusBody
        empty
        emptyTitle={t("Gloom Cloud is disabled.")}
        emptyMessage={t("Enable the Gloom Cloud plugin to access this dataset.")}
      />
    );
  }
  if (offer.pending || offer.none) return <LockState none={offer.none} />;
  // The status body carries the pane inset that a bare EmptyState lacks.
  return (
    <PaneStatusBody
      empty
      emptyTitle={t(title)}
      emptyMessage={t(message)}
      emptyHint={offer.free}
      actions={<>
        <Button label={t("Upgrade to Pro")} onPress={openUpgrade} />
        <Button label={t("Manage account")} variant="secondary" onPress={openPlan} />
      </>}
    />
  );
}
