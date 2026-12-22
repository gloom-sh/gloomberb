/** The account gates panes share. */
import { useEffect, useId, useSyncExternalStore, type ReactNode } from "react";
import { Box, Text, TextAttributes, useUiCapabilities } from "../../../ui";
import { Button, ButtonActionScope, Icon, PaneStatusBody, usePaneMenuItems } from "../../../components";
import { NATIVE_STATE_INSET } from "../../../components/ui/status";
import { usePluginAppActions } from "../../runtime";
import { colors } from "../../../theme/colors";
import { blendHex } from "../../../theme/color-utils";
import { useThemeColors } from "../../../theme/theme-context";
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

/** Cells the card's lines wrap at: a sentence reads as a block in the middle, not as one line across a wide pane. */
const WALL_CARD_WIDTH = 60;
/** Rows a pane needs before the card leaves its top for its middle. */
const WALL_CENTRE_MIN_ROWS = 12;
/** Rows the card is centred in: a tall pane (a phone's) keeps it near the top, where the pane was opened. */
const WALL_STAGE_ROWS = 28;

/**
 * What a wall draws: one card in the middle of the pane with the plan it needs, what is
 * behind it and the buttons, in the plan dialog's own look, so a locked pane reads as an
 * offer and not as an empty result.
 */
export function WallCard({ gate, plan, title, message, hint, actions, width, height }: {
  /** The markers the pane reports read: a sign-in wall names its kind, a Pro wall is a pane status. */
  gate: "verify-email" | "pro" | "free" | "upgrade";
  /** Names the paid plan above the title. */
  plan?: "Pro";
  title: string;
  message?: string;
  hint?: string;
  actions: ReactNode;
  width?: number;
  height?: number;
}) {
  const theme = useThemeColors();
  const native = useUiCapabilities().nativePaneChrome === true;
  const planColor = blendHex(theme.positive, theme.textBright, 0.45);
  const reading = native ? { fontFamily: "var(--gloom-font-reading)", fontSize: "var(--gloom-type-body)", lineHeight: 1.5 } : undefined;
  const centred = height === undefined || height >= WALL_CENTRE_MIN_ROWS;
  return (
    <Box
      width={width}
      height={height === undefined ? undefined : Math.min(height, WALL_STAGE_ROWS)}
      flexGrow={height === undefined ? 1 : undefined}
      flexDirection="column"
      alignItems="center"
      justifyContent={centred ? "center" : "flex-start"}
      paddingX={1}
      paddingY={1}
      data-gloom-ui={gate === "upgrade" ? "pane-status" : "sign-in-wall"}
      data-gloom-status={gate === "upgrade" ? "empty" : undefined}
      data-gloom-sign-in={gate === "upgrade" ? undefined : gate}
      style={native ? NATIVE_STATE_INSET : undefined}
    >
      <Box
        flexDirection="column"
        width={Math.max(1, Math.min(WALL_CARD_WIDTH, (width ?? WALL_CARD_WIDTH + 2) - 2))}
        data-gloom-ui="empty-state"
        data-gloom-status="empty"
        data-gloom-role="wall-card"
        style={native ? {
          maxWidth: "100%",
          gap: "var(--gloom-space-sm)",
          padding: "var(--gloom-space-lg)",
          background: "var(--gloom-surface-raised)",
          border: "1px solid var(--gloom-control-border)",
          borderRadius: "var(--gloom-radius-lg)",
          boxSizing: "border-box",
        } : undefined}
      >
        {plan && (
          <Box flexDirection="row" gap={1} alignItems="center">
            <Icon name="lock" size={11} color={planColor} />
            <Text fg={planColor} attributes={TextAttributes.BOLD}>{`Gloom ${plan}`}</Text>
          </Box>
        )}
        <Box>
          <Text fg={theme.textBright} attributes={TextAttributes.BOLD} wrapText
            style={native ? { fontSize: "var(--gloom-type-title)", letterSpacing: "-0.05em", lineHeight: 1.2 } : undefined}>{title}</Text>
        </Box>
        {message && <Box><Text fg={theme.text} wrapText style={reading}>{message}</Text></Box>}
        {hint && <Box><Text fg={theme.textDim} wrapText style={reading}>{hint}</Text></Box>}
        {/* Wraps in a narrow pane rather than clipping the second action; a terminal wraps without a blank row. */}
        <Box flexDirection="row" flexWrap="wrap" gap={1} rowGap={native ? undefined : 0} marginTop={1}>
          <ButtonActionScope>{actions}</ButtonActionScope>
        </Box>
      </Box>
    </Box>
  );
}

/** The account wall for a pane body that cannot render until the account is right. */
export function CloudSignInWall({ placement, action, needsVerification = false, pro = false, hint: paneHint, message, lock, symbol, exchange, width, height }: SignInWallProps) {
  const cloudPrompts = useCloudPromptsActive();
  const { openCommandBar } = usePluginAppActions();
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
  // The card names the plan above the title, so the sentence is the same with and without Pro.
  const title = needsVerification
    ? tf("Verify your email to {action}.", { action: t(action) })
    : tf("Sign in to {action}.", { action: t(action) });
  const authenticate = (mode: AccountMode) => {
    recordWallCtaClicked(placement, mode);
    openAuth(openCommandBar, mode, placement);
  };

  return (
    <WallCard
      gate={needsVerification ? "verify-email" : pro ? "pro" : "free"}
      plan={pro ? "Pro" : undefined}
      title={title}
      message={pro && !needsVerification && message ? t(message) : undefined}
      hint={hint}
      width={width}
      height={height}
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
  );
}

/** The upgrade wall for a pane body that needs Pro; Manage account covers a plan the account already has. */
export function CloudProWall({ placement, title, message, lock, symbol, exchange, width, height }: ProWallProps) {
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
  return (
    <WallCard
      gate="upgrade"
      plan="Pro"
      title={t(title)}
      message={t(message)}
      hint={offer.free}
      width={width}
      height={height}
      actions={<>
        <Button label={t("Upgrade to Pro")} variant="primary" onPress={openUpgrade} />
        <Button label={t("Manage account")} variant="secondary" onPress={openPlan} />
      </>}
    />
  );
}
