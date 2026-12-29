import { plusAction } from "../account/upgrade-pitch";
import { useMinuteClock } from "../react/minute-clock";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType, type ReactNode } from "react";
import type { PaidCloudPlan } from "../api-client";
import { freeQuotesDelayMinutes, usePlanAccess, type PlanAccess, type QuoteDelayFacts } from "../api-client/plan-access";
import type { DataTableCell, PaneFooterSegment, PaneHint } from "../components";
import { Icon, PaneStatusBody } from "../components";
import { delayedFooterSegment } from "../components/layout/pane/footer/model";
import { t, tf } from "../i18n";
import { useAppLanguage } from "../i18n/react";
import { useViewport } from "../react/input";
import { useThemeColors } from "../theme/theme-context";
import { Box, Text, useRendererHost, useUiCapabilities, type RendererHost } from "../ui";
import { useOptionalDialog, type DialogApi } from "../ui/dialog";
import { createListenerSet } from "../utils/listeners";
import { CLOUD_PLAN_KEY, isCloudPromptsActive, proUpgradeHints, useCloudPromptsActive } from "./cloud-prompts";
import { refusalWall } from "./builtin/shared/cloud-denied";
import type { ProLock } from "./builtin/shared/pro-lock-note";
import { useBoundTicker } from "./builtin/shared/ticker-request";

export { CLOUD_PLAN_KEY, proUpgradeHints };

export interface InlineAuthActionsProps {
  showSignup?: boolean;
  needsVerification?: boolean;
  variant?: "buttons" | "plain";
  placement?: string;
}

export interface SignInWallProps {
  placement: string;
  width?: number;
  height?: number;
  symbol?: string | null;
  exchange?: string;
  action: string;
  needsVerification?: boolean;
  pro?: boolean;
  /** What a Pro feature holds, said to a signed-out reader as its Pro wall says it. */
  message?: string;
  hint?: string;
  lock?: ProLock;
}

export interface ProWallProps {
  /** Left out, the wall takes the room its pane gives it, as the sign-in wall does. */
  width?: number;
  height?: number;
  symbol?: string | null;
  exchange?: string;
  placement: string;
  title: string;
  message: string;
  lock?: ProLock;
}

export interface ProFeatureWallCopy {
  placement: string;
  action: string;
  title: string;
  message: string;
  lock?: ProLock;
}

export type ReadGuard = <T>(read: Promise<T>) => Promise<T>;

export interface CloudAccessFooterOptions {
  delayLabel: string;
  focused: boolean;
  shortcutScope?: string;
  degraded?: boolean;
  showDelayLabel?: boolean;
  segmentId?: string;
  placement?: string;
}

export interface CloudAccessFooter {
  access: PlanAccess;
  segment: PaneFooterSegment | null;
  hint: PaneHint | null;
  openUpgrade: () => void;
}

export interface CloudUpgradeActionContext {
  rendererHost: RendererHost;
  dialog: DialogApi | null;
  getViewportWidth: () => number;
  placement: string;
  plan: PaidCloudPlan;
  continueUpgrade: (options: unknown) => Promise<void>;
}

/** UI and checkout actions injected by the Gloom Cloud plugin during `setup()`. */
export interface CloudPromptUiProvider {
  SignInWall: ComponentType<SignInWallProps>;
  ProWall: ComponentType<ProWallProps>;
  InlineAuthActions: ComponentType<InlineAuthActionsProps>;
  runUpgrade: (context: CloudUpgradeActionContext, options?: unknown) => Promise<void>;
  registerOpener: (opener: (options?: unknown) => void) => () => void;
  openUpgradeUrl: (placement: string, plan: PaidCloudPlan) => boolean;
  openBillingPortal: (rendererHost: Pick<RendererHost, "openExternal">) => Promise<void>;
  openPlan: () => void;
  refreshChatSession: () => Promise<void> | void;
}

const providerListeners = createListenerSet();
let registeredProvider: CloudPromptUiProvider | null = null;
let providerVersion = 0;

/** Registers the active Gloom Cloud UI provider; returns a disposer for `dispose()`. */
export function registerCloudPromptUi(provider: CloudPromptUiProvider): () => void {
  registeredProvider = provider;
  providerVersion += 1;
  providerListeners.notify();
  return () => {
    if (registeredProvider !== provider) return;
    registeredProvider = null;
    providerVersion += 1;
    providerListeners.notify();
  };
}

function useCloudPromptUiProvider(): CloudPromptUiProvider | null {
  useSyncExternalStore(providerListeners.subscribe, () => providerVersion, () => providerVersion);
  const active = useCloudPromptsActive();
  return active ? registeredProvider : null;
}

export function resetCloudPromptUiForTests(): void {
  if (!registeredProvider) return;
  registeredProvider = null;
  providerVersion += 1;
  providerListeners.notify();
}

export function InlineAuthActions(props: InlineAuthActionsProps) {
  const provider = useCloudPromptUiProvider();
  if (!provider) return null;
  const Component = provider.InlineAuthActions;
  return <Component {...props} />;
}

export function SignInWall(props: SignInWallProps) {
  const provider = useCloudPromptUiProvider();
  if (provider) {
    const Component = provider.SignInWall;
    return <Component {...props} />;
  }
  return (
    <PaneStatusBody
      empty
      emptyTitle={t("Gloom Cloud is disabled.")}
      emptyMessage={t("Enable the Gloom Cloud plugin to sign in.")}
    />
  );
}

export function ProWall(props: ProWallProps) {
  const provider = useCloudPromptUiProvider();
  if (provider) {
    const Component = provider.ProWall;
    return <Component {...props} />;
  }
  return (
    <PaneStatusBody
      empty
      emptyTitle={t("Gloom Cloud is disabled.")}
      emptyMessage={t("Enable the Gloom Cloud plugin to access this dataset.")}
    />
  );
}

export function Blurred({ children }: { children: ReactNode }) {
  return (
    <Box flexDirection="row" data-gloom-report-ignore="true" aria-hidden="true" style={{ filter: "blur(5px)", userSelect: "none", WebkitUserSelect: "none" }}>
      {children}
    </Box>
  );
}

export function UpgradeLabel({ text, onPress, role, plan }: { text: string; onPress: () => void; role?: string; plan?: string }) {
  const provider = useCloudPromptUiProvider();
  const colors = useThemeColors();
  const { nativePaneChrome } = useUiCapabilities();
  if (!plan && !provider) return null;
  return (
    <Box flexDirection="row" alignItems={nativePaneChrome ? "center" : undefined} gap={1} onMouseDown={onPress} style={{ cursor: "pointer" }} data-gloom-role={role} data-gloom-ui="pro-lock" data-gloom-lock-plan={plan}>
      <Icon name="lock" size={11} color={nativePaneChrome ? "var(--gloom-locked)" : colors.textBright} />
      <Text fg={colors.textBright}>{text}</Text>
    </Box>
  );
}

export function LockedOverlay({ rows, text, onPress, role }: { rows: number; text: string; onPress: () => void; role?: string }) {
  const provider = useCloudPromptUiProvider();
  const { cellHeightPx = 18 } = useUiCapabilities();
  if (!provider) return null;
  return (
    <Box
      style={{
        position: "absolute",
        top: -rows * cellHeightPx,
        left: 0,
        width: "100%",
        height: rows * cellHeightPx,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        pointerEvents: "none",
      }}
    >
      <Box style={{ pointerEvents: "auto", cursor: "pointer" }}>
        <UpgradeLabel text={text} onPress={onPress} role={role} />
      </Box>
    </Box>
  );
}

export function lockedTableCell({
  desktop,
  isLabelCell,
  upgradeText,
  labelText = upgradeText,
  blurText = "Hidden",
  shadeText = "░░░░",
  onUpgrade,
  role,
  dimColor,
  onMouseDown,
}: {
  desktop: boolean;
  isLabelCell: boolean;
  upgradeText: string;
  labelText?: string;
  blurText?: string;
  shadeText?: string;
  onUpgrade: () => void;
  role?: string;
  dimColor: string;
  onMouseDown?: () => void;
}): DataTableCell {
  if (!desktop && isLabelCell) {
    const promptsActive = !!registeredProvider && isCloudPromptsActive();
    return {
      text: promptsActive ? labelText : shadeText,
      ...(promptsActive
        ? { content: <UpgradeLabel text={upgradeText} onPress={onUpgrade} role={role} />, ...(onMouseDown ? { onMouseDown } : {}) }
        : { color: dimColor }),
    };
  }
  return desktop
    ? { text: "", content: <Blurred><Text fg={dimColor}>{blurText}</Text></Blurred> }
    : { text: shadeText, color: dimColor };
}

export function lockedTableOverlay(
  rows: number,
  desktop: boolean,
  text: string,
  onPress: () => void,
  role?: string,
): ReactNode {
  return rows > 0 && desktop ? <LockedOverlay rows={rows} text={text} onPress={onPress} role={role} /> : undefined;
}

export function openCloudUpgradeUrl(placement: string, plan: PaidCloudPlan = "pro"): boolean {
  if (!isCloudPromptsActive() || !registeredProvider) return false;
  return registeredProvider.openUpgradeUrl(placement, plan);
}

export function refreshCloudChatSession(): Promise<void> | void {
  if (!isCloudPromptsActive() || !registeredProvider) return;
  return registeredProvider.refreshChatSession();
}

export function useCloudUpgradeAction(placement: string, plan: PaidCloudPlan = "pro"): (options?: unknown) => Promise<void> {
  const provider = useCloudPromptUiProvider();
  const rendererHost = useRendererHost();
  const dialog = useOptionalDialog();
  const viewport = useViewport();
  const viewportWidthRef = useRef(viewport.width);
  viewportWidthRef.current = viewport.width;

  const openUpgrade = useCallback(async (options?: unknown) => {
    if (!provider || !isCloudPromptsActive()) return;
    await provider.runUpgrade({
      rendererHost,
      dialog,
      getViewportWidth: () => viewportWidthRef.current,
      placement,
      plan,
      continueUpgrade: (nextOptions) => openUpgradeRef.current(nextOptions),
    }, options);
  }, [dialog, placement, plan, provider, rendererHost]);

  const openUpgradeRef = useRef(openUpgrade);
  openUpgradeRef.current = openUpgrade;

  useEffect(() => {
    if (!provider) return;
    return provider.registerOpener(openUpgrade);
  }, [openUpgrade, provider]);

  return openUpgrade;
}

export function useBillingPortalAction(): () => Promise<void> {
  const provider = useCloudPromptUiProvider();
  const rendererHost = useRendererHost();
  return useCallback(async () => {
    if (!provider || !isCloudPromptsActive()) return;
    await provider.openBillingPortal(rendererHost);
  }, [provider, rendererHost]);
}

export function useCloudPlanAction(): () => void {
  const provider = useCloudPromptUiProvider();
  return useCallback(() => {
    if (!provider || !isCloudPromptsActive()) return;
    provider.openPlan();
  }, [provider]);
}

export function useCloudAccessFooter({
  focused,
  delayLabel,
  degraded = true,
  showDelayLabel,
  segmentId = "cloud-access",
  shortcutScope,
  placement = segmentId,
}: CloudAccessFooterOptions): CloudAccessFooter {
  const language = useAppLanguage();
  const access = usePlanAccess();
  const provider = useCloudPromptUiProvider();
  const cloudPrompts = !!provider;
  const openUpgrade = useCloudUpgradeAction(placement, "plus");
  const openPlan = useCloudPlanAction();

  const showTrial = focused && cloudPrompts && access.isTrialActive;
  const showUpgrade = !access.isTrialActive && !access.hasLiveAccess && degraded;
  const plusTrial = access.tier === "plus";
  const now = useMinuteClock(focused && !!shortcutScope && showUpgrade && cloudPrompts);
  const action = useMemo(() => shortcutScope && showUpgrade && cloudPrompts ? plusAction(placement, now) : "", [cloudPrompts, language, now, placement, shortcutScope, showUpgrade]);

  const segment = useMemo<PaneFooterSegment | null>(() => {
    if (showTrial) {
      const label = plusTrial ? t("Manage Plus plan") : t("Manage Pro plan");
      return {
        id: segmentId,
        onPress: openPlan,
        ...(shortcutScope ? { shortcut: CLOUD_PLAN_KEY, label, title: `${label} (${CLOUD_PLAN_KEY})` } : {}),
        parts: [{
          text: plusTrial
            ? tf("Plus trial · {days}d left", { days: access.trialDaysLeft })
            : tf("Pro trial · {days}d left", { days: access.trialDaysLeft }),
          tone: "positive",
        }],
      };
    }
    if (!showUpgrade) return null;
    return delayedFooterSegment({
      id: segmentId,
      detail: !focused || !cloudPrompts || shortcutScope
        ? tf("{delay} delayed", { delay: delayLabel })
        : tf("{delay} delayed · try Plus live", { delay: delayLabel }),
      delay: delayLabel,
      onPress: cloudPrompts ? openUpgrade : undefined,
      showLabel: showDelayLabel,
    });
  }, [
    access.trialDaysLeft,
    cloudPrompts,
    delayLabel,
    focused,
    language,
    openPlan,
    openUpgrade,
    plusTrial,
    segmentId,
    shortcutScope,
    showTrial,
    showUpgrade,
    showDelayLabel,
  ]);

  const hint = useMemo<PaneHint | null>(
    () => (focused && cloudPrompts && shortcutScope && showUpgrade
      ? { id: `${segmentId}-upgrade`, key: CLOUD_PLAN_KEY, label: action, title: tf("{action} with Plus", { action }), onPress: openUpgrade }
      : null),
    [action, cloudPrompts, focused, language, openUpgrade, segmentId, shortcutScope, showUpgrade],
  );

  return { access, hint, openUpgrade, segment };
}

export function useQuoteDelayFooter(
  quotes: Iterable<QuoteDelayFacts | null | undefined>,
  placement: string,
  observedDelayMinutes?: number,
): PaneFooterSegment | null {
  const language = useAppLanguage();
  const access = usePlanAccess();
  const cloudPrompts = !!useCloudPromptUiProvider();
  const minutes = access.hasLiveAccess ? null : Math.max(observedDelayMinutes ?? 0, freeQuotesDelayMinutes(access, quotes) ?? 0) || null;
  const openUpgrade = useCloudUpgradeAction(placement, "plus");
  return useMemo(() => (minutes == null ? null : delayedFooterSegment({
    id: "quote-delay",
    detail: cloudPrompts
      ? tf("{delay} delayed · try Plus live", { delay: `${minutes}m` })
      : tf("{delay} delayed", { delay: `${minutes}m` }),
    delay: `${minutes}m`,
    onPress: cloudPrompts ? openUpgrade : undefined,
    quoteStatus: true,
  })), [cloudPrompts, language, minutes, openUpgrade]);
}

export function useListDelayFooter(delayMinutes: number | null, placement: string): PaneFooterSegment | null {
  const language = useAppLanguage();
  const { hasLiveAccess } = usePlanAccess();
  const cloudPrompts = !!useCloudPromptUiProvider();
  const openUpgrade = useCloudUpgradeAction(placement, "plus");
  return useMemo(() => {
    if (delayMinutes == null) return null;
    const delay = tf("{count}m", { count: delayMinutes });
    const upgrade = cloudPrompts && !hasLiveAccess;
    return delayedFooterSegment({
      id: "list-delay",
      detail: upgrade ? tf("{delay} delayed · try Plus live", { delay }) : tf("{delay} delayed", { delay }),
      delay,
      onPress: upgrade ? openUpgrade : undefined,
    });
  }, [cloudPrompts, delayMinutes, hasLiveAccess, language, openUpgrade]);
}

export function useProFeatureWall(copy: ProFeatureWallCopy, size: { width: number; height: number }, options: { preview?: boolean } = {}): {
  wall: ReactNode;
  guard: ReadGuard;
} {
  const access = usePlanAccess();
  const { symbol, exchange } = useBoundTicker();
  const [failure, setFailure] = useState<unknown>(null);
  // Another account, plan or company is another question.
  useEffect(() => setFailure(null), [access.signedIn, access.emailVerified, access.hasProAccess, symbol, exchange]);
  const refused = refusalWall(failure, access);
  const guard: ReadGuard = useCallback(<T,>(read: Promise<T>) => read.catch((error: unknown) => {
    setFailure(error);
    throw error;
  }), []);

  const gated = !options.preview;
  let wall: ReactNode = null;
  if ((gated && !access.signedIn) || refused === "sign-in") {
    wall = <SignInWall placement={`${copy.placement.replace(/-wall$/, "")}-signin`} {...size} symbol={symbol} exchange={exchange} action={copy.action} message={copy.message} lock={copy.lock} pro />;
  } else if ((gated && !access.emailVerified) || refused === "verify-email") {
    wall = <SignInWall placement={`${copy.placement.replace(/-wall$/, "")}-signin`} {...size} symbol={symbol} exchange={exchange} action={copy.action} lock={copy.lock} needsVerification />;
  } else if ((gated && !access.hasProAccess) || refused === "pro") {
    wall = <ProWall placement={copy.placement} title={copy.title} message={copy.message} lock={copy.lock} {...size} symbol={symbol} exchange={exchange} />;
  }
  return { wall, guard };
}
