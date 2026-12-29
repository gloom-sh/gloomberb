/** The account gates panes share. */
import { Fragment, useContext, useEffect, useId, useLayoutEffect, useReducer, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { Box, Text, TextAttributes, useUiCapabilities, type BoxRenderable } from "../../../ui";
import { Button, ButtonActionScope, Icon, PaneStatusBody, usePaneMenuItems } from "../../../components";
import { NATIVE_STATE_INSET } from "../../../components/ui/status";
import { usePluginAppActions } from "../../runtime";
import { colors } from "../../../theme/colors";
import { blendHex } from "../../../theme/color-utils";
import { useThemeColors } from "../../../theme/theme-context";
import { wrapTextLines } from "../../../utils/text-wrap";
import { t, tf } from "../../../i18n";
import { useCloudPlanAction, useCloudUpgradeAction, type InlineAuthActionsProps, type ProWallProps, type SignInWallProps } from "../../cloud-ui";
import { requestAuthDialog, requestEmailConfirmation } from "../../../account/auth-dialog";
import type { AccountMode } from "../../../account/auth-model";
import { useAccountActions } from "../../../account/had-account";
import { apiClient } from "../../../api-client";
import { recordWallCtaClicked, recordWallViewed } from "../../../api-client/research-activity";
import { usePaneVisible } from "../../../state/app/activity";
import { useLockWall } from "./lock-wall";
import { knownResearchWall } from "./research-walls";
import { PaneSurfaceContext } from "../../../components/ui/refused-read";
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
const ACTION_LABEL: Record<AccountMode, string> = { signup: "Sign up free", login: "Log in" };

/**
 * What every "Resend Verification Email" button does: sends the link and opens the confirmation
 * dialog, which names the address and carries on once the link is opened.
 */
function resendVerification(openCommandBar: (query?: string) => void) {
  if (!requestEmailConfirmation()) openCommandBar(RESEND_VERIFICATION);
}

/** The account actions as buttons: Sign up free and Log in, the main one first, or the resend for an unconfirmed address. */
function AuthButtons({ actions, signUpLabel = ACTION_LABEL.signup, needsVerification, onAuth, onResend, stopPropagation = false }: {
  actions: readonly AccountMode[];
  signUpLabel?: string;
  needsVerification: boolean;
  onAuth: (mode: AccountMode) => void;
  onResend: () => void;
  /** Inside a surface with its own pointer handling (the chat), a press stays on the button. */
  stopPropagation?: boolean;
}) {
  if (needsVerification) return <Button label={t(RESEND_VERIFICATION)} stopPropagation={stopPropagation} onPress={onResend} />;
  return actions.map((mode, index) => (
    <Button
      key={mode}
      label={t(mode === "signup" ? signUpLabel : ACTION_LABEL.login)}
      variant={index === 0 ? "primary" : "secondary"}
      stopPropagation={stopPropagation}
      onPress={() => onAuth(mode)}
    />
  ));
}

export function CloudInlineAuthActions({ showSignup = true, needsVerification = false, variant = "buttons", placement = "inline-auth" }: InlineAuthActionsProps) {
  const cloudPrompts = useCloudPromptsActive();
  const actions = useAccountActions(showSignup);
  const { openCommandBar } = usePluginAppActions();
  const authenticate = (mode: AccountMode) => openAuth(openCommandBar, mode, placement);
  const resend = () => resendVerification(openCommandBar);
  // Inside a pane (the chat composer) the pane menu lists them, so they need
  // no mouse; the status bar copy has the Log In command instead.
  usePaneMenuItems(`inline-auth:${useId()}`, () => {
    if (!cloudPrompts) return null;
    return needsVerification
      ? [{ id: "resend-verification", label: t(RESEND_VERIFICATION), onSelect: resend }]
      : actions.map((mode) => ({ id: mode === "signup" ? "sign-up" : "log-in", label: t(ACTION_LABEL[mode]), onSelect: () => authenticate(mode) }));
  }, [cloudPrompts, openCommandBar, needsVerification, actions.join(), placement]);
  if (!cloudPrompts) return null;
  if (variant === "plain") {
    return (
      <Box flexDirection="row">
        {actions.map((mode, index) => (
          <Fragment key={mode}>
            {index > 0 && <Text fg={colors.textDim}> / </Text>}
            <Button label={t(ACTION_LABEL[mode])} variant="plain" compact stopPropagation onPress={() => authenticate(mode)} />
          </Fragment>
        ))}
      </Box>
    );
  }
  // The row a wall's actions sit in (EmptyState), wrapping in a narrow pane.
  return (
    <Box flexDirection="row" flexWrap="wrap" gap={1}>
      <AuthButtons actions={actions} needsVerification={needsVerification} onAuth={authenticate} onResend={resend} stopPropagation />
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
/** A tenth of a row: a card as tall as its room fits it. */
const WALL_SAME_ROWS = 0.1;

/**
 * How much of the card a pane has room for. One too short for the whole card leaves out
 * the free line (1), then what the pane holds (2): the title and the buttons always show.
 */
export type WallFit = 0 | 1 | 2;

/** Terminal: the step a room of `roomRows` rows has room for, from the rows each part of the card takes. */
export function wallFitForRows(rows: { plan: number; title: number; message: number; hint: number }, roomRows: number | undefined): WallFit {
  if (roomRows === undefined) return 0;
  // With what always shows: a blank row above the buttons, and the buttons.
  const kept = rows.plan + rows.title + 2;
  if (kept + rows.message + rows.hint <= roomRows) return 0;
  return kept + rows.message <= roomRows ? 1 : 2;
}

/**
 * Desktop: the step to draw next, from the height the card was just laid out at and the
 * room it has. It gives a part up while the card is taller than its room, and takes the
 * last one back once the room is what that step was seen to need (`roomier`).
 */
export function nextWallFit(fit: WallFit, cardHeight: number, roomHeight: number, roomier: number | undefined): WallFit {
  if (cardHeight > roomHeight + WALL_SAME_ROWS && fit < 2) return (fit + 1) as WallFit;
  if (fit > 0 && roomier !== undefined && roomier <= roomHeight + WALL_SAME_ROWS) return (fit - 1) as WallFit;
  return fit;
}

/** Desktop: the step the browser's own layout has room for. The terminal counts rows instead (`wallFitForRows`). */
function useMeasuredWallFit(native: boolean, room: RefObject<BoxRenderable | null>, card: RefObject<BoxRenderable | null>, content: string): WallFit {
  const [fit, setFit] = useState<WallFit>(0);
  const [, laidOutAgain] = useReducer((count: number) => count + 1, 0);
  /** The height each step was last laid out at, for this text at this width. */
  const seen = useRef<{ content: string; width: number; needs: Array<number | undefined> }>({ content, width: 0, needs: [] });
  useLayoutEffect(() => (native ? room.current?.observeSize?.(() => laidOutAgain()) : undefined), [native, room]);
  useLayoutEffect(() => {
    if (!native) return;
    const roomHeight = Number(room.current?.height);
    const roomWidth = Number(room.current?.width);
    const cardHeight = Number(card.current?.height);
    // Not displayed (a tab kept mounted behind another) has no size to go by.
    if (!(roomHeight > 0) || !(cardHeight > 0)) return;
    if (seen.current.content !== content || Math.abs(seen.current.width - roomWidth) > WALL_SAME_ROWS) {
      // Other text, or the same text wrapping at another width: the whole card gets its try again.
      seen.current = { content, width: roomWidth, needs: [] };
      if (fit !== 0) {
        setFit(0);
        return;
      }
    }
    const needs = seen.current.needs;
    needs[fit] = cardHeight;
    const next = nextWallFit(fit, cardHeight, roomHeight, fit > 0 ? needs[fit - 1] : undefined);
    if (next !== fit) setFit(next);
  });
  return native ? fit : 0;
}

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
  const roomRef = useRef<BoxRenderable | null>(null);
  const cardRef = useRef<BoxRenderable | null>(null);
  // Terminal: the cells the layout gives a wall that is not told its pane's size.
  const [laidOut, setLaidOut] = useState<{ width: number; height: number } | null>(null);
  const readRoom = () => {
    const roomWidth = Number(roomRef.current?.width);
    const roomHeight = Number(roomRef.current?.height);
    if (!(roomWidth > 0) || !(roomHeight > 0)) return;
    setLaidOut((current) => (current?.width === roomWidth && current.height === roomHeight ? current : { width: roomWidth, height: roomHeight }));
  };
  const told = width !== undefined && height !== undefined;
  useLayoutEffect(() => {
    if (!native && !told) readRoom();
  });
  // The room inside the wall's own row and column of padding on each side.
  const roomWidth = native ? undefined : width !== undefined ? width - 2 : laidOut?.width;
  const roomHeight = native ? undefined : height !== undefined ? Math.min(height, WALL_STAGE_ROWS) - 2 : laidOut?.height;
  const centred = native
    ? height === undefined || height >= WALL_CENTRE_MIN_ROWS
    : roomHeight === undefined || roomHeight + 2 >= WALL_CENTRE_MIN_ROWS;
  // Desktop: the card's cells, held to its room by CSS. Terminal: the cells of its room, once they are known.
  const cardWidth = native
    ? Math.max(1, Math.min(WALL_CARD_WIDTH, (width ?? WALL_CARD_WIDTH + 2) - 2))
    : roomWidth === undefined ? undefined : Math.max(1, Math.min(WALL_CARD_WIDTH, roomWidth));
  // The browser wraps a paragraph itself. A terminal gets the lines it wraps to, a row each: its
  // own wrap starts a line with the space it broke at when the line before fills the card.
  const wraps = native || cardWidth === undefined;
  const lines = (text: string | undefined) => (!text ? [] : wraps ? [text] : wrapTextLines(text, cardWidth));
  const titleLines = lines(title);
  const messageLines = lines(message);
  const hintLines = lines(hint);
  const measured = useMeasuredWallFit(native, roomRef, cardRef, `${plan ?? ""}\n${title}\n${message ?? ""}\n${hint ?? ""}`);
  const fit = native ? measured : wraps ? 0
    : wallFitForRows({ plan: plan ? 1 : 0, title: titleLines.length, message: messageLines.length, hint: hintLines.length }, roomHeight);
  return (
    <Box
      width={width}
      height={height === undefined ? undefined : Math.min(height, WALL_STAGE_ROWS)}
      // A wall that is not told its pane's size fills it, up to the same rows: the card sits at one height in every pane.
      flexGrow={height === undefined ? 1 : undefined}
      maxHeight={height === undefined ? WALL_STAGE_ROWS : undefined}
      flexDirection="column"
      paddingX={1}
      paddingY={1}
      data-gloom-ui={gate === "upgrade" ? "pane-status" : "sign-in-wall"}
      data-gloom-status={gate === "upgrade" ? "empty" : undefined}
      data-gloom-sign-in={gate === "upgrade" ? undefined : gate}
      style={native ? NATIVE_STATE_INSET : undefined}
    >
      {/* The room the card has: what the pane gives the wall, inside its inset. */}
      <Box ref={roomRef} onSizeChange={native || told ? undefined : readRoom} flexGrow={1} minHeight={0} flexDirection="column"
        alignItems="center" justifyContent={centred ? "center" : "flex-start"}>
        <Box
          ref={cardRef}
          flexDirection="column"
          flexShrink={0}
          // Until a terminal knows its room, the card is as wide as the room lets it be.
          width={cardWidth ?? "100%"}
          maxWidth={native ? undefined : WALL_CARD_WIDTH}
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
          <Box flexDirection="column">
            {titleLines.map((line, index) => (
              <Text key={index} fg={theme.textBright} attributes={TextAttributes.BOLD} wrapText={wraps}
                style={native ? { fontSize: "var(--gloom-type-title)", letterSpacing: "-0.05em", lineHeight: 1.2 } : undefined}>{line}</Text>
            ))}
          </Box>
          {fit < 2 && messageLines.length > 0 && (
            <Box flexDirection="column">
              {messageLines.map((line, index) => <Text key={index} fg={theme.text} wrapText={wraps} style={reading}>{line}</Text>)}
            </Box>
          )}
          {fit < 1 && hintLines.length > 0 && (
            <Box flexDirection="column">
              {hintLines.map((line, index) => <Text key={index} fg={theme.textDim} wrapText={wraps} style={reading}>{line}</Text>)}
            </Box>
          )}
          {/* Wraps in a narrow pane rather than clipping the second action; a terminal wraps without a blank row. */}
          <Box flexDirection="row" flexWrap="wrap" gap={1} rowGap={native ? undefined : 0} marginTop={1}>
            <ButtonActionScope>{actions}</ButtonActionScope>
          </Box>
        </Box>
      </Box>
    </Box>
  );
}

/** The account wall for a pane body that cannot render until the account is right. */
export function CloudSignInWall({ placement, action, needsVerification = false, pro: paneIsPro = false, hint: paneHint, message: paneMessage, lock, symbol, exchange, width, height }: SignInWallProps) {
  // A function kept for Pro asks for Pro however its pane words the wall: an account alone would open nothing more.
  const research = knownResearchWall(useContext(PaneSurfaceContext));
  const pro = paneIsPro || (!!research && !needsVerification);
  const message = paneMessage ?? research?.message;
  const cloudPrompts = useCloudPromptsActive();
  const { openCommandBar } = usePluginAppActions();
  const review = useCloudUpgradeAction(placement);
  const accountActions = useAccountActions();
  // An account alone does not open what is kept for Pro, so its card reviews the plan, which signs the reader up on the way.
  const reviewPlan = pro || placement === "flow-signin";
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
    if (mode === "signup" && reviewPlan) return review();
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
      actions={
        <AuthButtons
          actions={accountActions}
          signUpLabel={reviewPlan ? "Review Pro" : undefined}
          needsVerification={needsVerification}
          onAuth={authenticate}
          onResend={() => resendVerification(openCommandBar)}
        />
      }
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
