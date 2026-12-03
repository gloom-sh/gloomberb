/**
 * The account gates panes share.
 *
 * `SignInWall` is the one wall a pane shows when it cannot load anything until
 * the account is right: same headline grammar, same explanation slot, same two
 * actions, wherever it appears. A pane only supplies the phrase that finishes
 * "Sign in to ...", so the copy stays in one voice instead of drifting per pane.
 * `InlineAuthActions` is the other shape: the same actions, drawn the same
 * way, in a surface that still shows something without them, such as the
 * chat composer of a saved login or an unverified account.
 * `ProWall` is the signed-in counterpart for a pane body that needs Pro.
 *
 * Both take the pane's `lock`, the description its `fn` lock note is written
 * from. The wall then says what that note knows, in one line: the free route
 * that has data for the pane's ticker. For a ticker no plan reads anything
 * for, it gives way to a plain empty state with no ask at all.
 */
import { useId } from "react";
import { Box, Text, useUiCapabilities } from "../../../ui";
import { Button, EmptyState, PaneStatusBody, usePaneMenuItems } from "../../../components";
import { NATIVE_STATE_INSET } from "../../../components/ui/status";
import { usePluginAppActions } from "../../runtime";
import { colors } from "../../../theme/colors";
import { t, tf } from "../../../i18n";
import { useCloudPlanAction, useCloudUpgradeAction } from "../shared/cloud-upgrade";
import { requestAuthDialog, requestEmailConfirmation } from "../../../account/auth-dialog";
import type { AccountMode } from "../../../account/auth-model";
import { recordWallCtaClicked } from "../../../api-client/research-activity";
import { useLockWall } from "../shared/lock-wall";
import type { ProLock } from "../shared/pro-lock-note";
import { useCloudPromptsActive } from "../../cloud-prompts";

function openAuth(
  openCommandBar: (query?: string) => void,
  mode: AccountMode,
) {
  if (!requestAuthDialog({ mode })) {
    openCommandBar(mode === "login" ? "Log In" : "Sign Up");
  }
}

const RESEND_VERIFICATION = "Resend Verification Email";

/**
 * What every "Resend Verification Email" button does: sends the link and
 * opens the confirmation dialog, which names the address and carries on once
 * the link is opened. Where no dialog can open, the command bar holds the
 * command, as before.
 */
function resendVerification(openCommandBar: (query?: string) => void) {
  if (!requestEmailConfirmation()) openCommandBar(RESEND_VERIFICATION);
}

/**
 * The account actions as buttons: Sign up free and Log in, or the resend for
 * an unconfirmed address. One look for the wall and for the inline copy, so
 * the same action never reads as two different controls.
 *
 * Where both show, Sign up free leads and is the primary: most people who
 * meet a wall have no account yet, and a Log in form is a dead end for them.
 * Log in stays beside it. A surface that offers Log in alone (a saved login)
 * keeps it as its primary.
 */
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

export interface InlineAuthActionsProps {
  showSignup?: boolean;
  /** The session exists but the address is unconfirmed: the resend replaces the sign-in buttons. */
  needsVerification?: boolean;
  /**
   * `buttons` is the wall's buttons in the wall's row, for a surface such as
   * the chat composer where the actions must read as controls. `plain` is
   * clickable text, for chrome that is itself a row of text (a status bar).
   */
  variant?: "buttons" | "plain";
}

export function InlineAuthActions({ showSignup = true, needsVerification = false, variant = "buttons" }: InlineAuthActionsProps) {
  const cloudPrompts = useCloudPromptsActive();
  const { openCommandBar } = usePluginAppActions();
  const authenticate = (mode: AccountMode) => openAuth(openCommandBar, mode);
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
  }, [cloudPrompts, openCommandBar, needsVerification, showSignup]);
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

export interface SignInWallProps {
  /** A fixed, content-free id for this wall, ending in -signin. */
  placement: string;
  width?: number;
  height?: number;
  symbol?: string | null;
  exchange?: string;
  /**
   * Finishes the headline: "Sign in to {action}." / "Verify your email to
   * {action}.". A lowercase verb phrase, no trailing period.
   */
  action: string;
  /** The session exists but the address is unconfirmed, so signing in again solves nothing. */
  needsVerification?: boolean;
  pro?: boolean;
  /** One line for anything the pane still has to explain; most panes need none. */
  hint?: string;
  /** The pane's lock, as its `fn` note has it: the wall names its free route for `symbol` after the hint. */
  lock?: ProLock;
}

/** The account wall for a pane body that cannot render until the account is right. */
export function SignInWall({ placement, action, needsVerification = false, pro = false, hint: paneHint, lock, symbol, exchange }: SignInWallProps) {
  const cloudPrompts = useCloudPromptsActive();
  const { openCommandBar } = usePluginAppActions();
  const { nativePaneChrome } = useUiCapabilities();
  const offer = useLockWall(cloudPrompts ? lock : undefined, "sign-in", symbol, exchange);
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
  const hint = [paneHint, offer.free].filter(Boolean).join(" ") || undefined;
  const title = needsVerification
    ? tf("Verify your email to {action}.", { action: t(action) })
    : pro ? tf("Gloom Cloud Pro: Sign in to {action}.", { action: t(action) })
      : tf("Sign in to {action}.", { action: t(action) });
  const authenticate = (mode: AccountMode) => {
    recordWallCtaClicked(placement, mode);
    openAuth(openCommandBar, mode);
  };

  return (
    <Box flexDirection="column" paddingX={1} paddingY={1} data-gloom-ui="sign-in-wall"
      data-gloom-sign-in={needsVerification ? "verify-email" : pro ? "pro" : "free"} style={nativePaneChrome ? NATIVE_STATE_INSET : undefined}>
      <EmptyState
        title={title}
        hint={hint}
        actions={(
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

export interface ProWallProps {
  width: number;
  height: number;
  symbol?: string | null;
  exchange?: string;
  /** The upgrade intent's placement id, e.g. "jobs-wall"; see `CloudUpgradeOptions.placement`. */
  placement: string;
  /** The headline, e.g. "Hiring data is part of Gloom Cloud Pro." */
  title: string;
  /** What Pro unlocks here. */
  message: string;
  /** The pane's lock, as its `fn` note has it: the wall names its free route for `symbol` in a line under the message. */
  lock?: ProLock;
}

/** The upgrade wall for a pane body that needs Pro; Manage account covers a plan the account already has. */
export function ProWall({ placement, title, message, lock, symbol, exchange }: ProWallProps) {
  const cloudPrompts = useCloudPromptsActive();
  const openUpgrade = useCloudUpgradeAction(placement);
  const openPlan = useCloudPlanAction();
  const offer = useLockWall(cloudPrompts ? lock : undefined, "pro", symbol, exchange);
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
      emptyTitle={title}
      emptyMessage={message}
      emptyHint={offer.free}
      actions={<>
        <Button label={t("Upgrade to Pro")} onPress={openUpgrade} />
        <Button label={t("Manage account")} variant="secondary" onPress={openPlan} />
      </>}
    />
  );
}
