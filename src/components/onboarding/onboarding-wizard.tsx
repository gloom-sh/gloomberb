import { planPitch } from "../../account/upgrade-pitch";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { recordResearchActivity, type ResearchActivity } from "../../api-client/research-activity";
import type { PaidCloudPlan } from "../../api-client";
import type { AppBrokerImportRuntime } from "../../app/runtime/broker-import";
import { type AppConfig, findPaneInstance, type OnboardingStage } from "../../types/config";
import { useBeforeShortcut, useViewport } from "../../react/input";
import { useKeybindings } from "../../app/keybindings";
import { useAppDispatch, useAppSelector, useAppStateRef } from "../../state/app/context";
import {
  Box,
  Text,
  useActionShortcut,
  useCommandBarShortcut,
  useRendererHost,
  useUiCapabilities,
  type InputRenderable,
} from "../../ui";
import { useDialogState } from "../../ui/dialog";
import { useThemeColors } from "../../theme/theme-context";
import { t, tf } from "../../i18n";
import { useAppLanguage } from "../../i18n/react";
import type { PluginRegistry } from "../../plugins/registry";
import { formatCloudPrice, monthsFreeYearly } from "../../account/billing";
import { planFeatureRows, proStepCopy } from "../../account/upgrade-dialog";
import { Button, Prose, SegmentedControl, terminalButtonColumns } from "../ui";
import { AccountStep, PortfolioStep } from "./onboarding-steps";
import { tuiPositionsPanelRows } from "./portfolio-step/positions-panel";
import {
  ONBOARDING_DESKTOP,
  OnboardingActions,
  OnboardingButton,
  OnboardingCoach,
  OnboardingFeature,
  OnboardingHeader,
  OnboardingModal,
  OnboardingTitle,
  onboardingCoachRows,
  onboardingDescriptionExtraRows,
  TERMINAL_CARD_INSET,
  terminalCardSize,
  type OnboardingSectionId,
} from "./onboarding-frame";
import { planProStep } from "./pro-step-layout";
import { wrapTextLines } from "../../utils/text-wrap";
import { useOnboardingAccount } from "./wizard-account";
import { useOnboardingBrokerSync } from "./wizard-broker-sync";
import { useOnboardingPositions } from "./wizard-positions";
import { DesksStep, toggleDeskChoice } from "./desks-step";
import {
  defaultSelectedOnboardingPlugins,
  getInstalledOnboardingPluginIds,
  hasInstallableOnboardingPlugins,
  ONBOARDING_RECOMMENDED_PLUGINS,
  PluginsStep,
  toggleOnboardingPlugin,
} from "./plugins-step";
import { TickersStep } from "./tickers-step";
import { useOnboardingTickers } from "./wizard-tickers";
import { getOnboardingProgress, isOnboardingWorkspaceBuilt, previousOnboardingStage } from "./wizard-model";
import {
  useOnboardingKeyboard,
  SKIP_SETUP_KEY,
  KEEP_FREE_KEY,
  CONNECT_BROKER_KEY,
  BROWSER_SIGN_IN_KEY,
  SKIP_DESKS_KEY,
  SKIP_PLUGINS_KEY,
  SKIP_TICKERS_KEY,
  SKIP_KEY,
  positionsSkipKey,
  CONTINUE_KEY,
  BACK_KEY,
  type PositionsButton,
} from "./onboarding-keyboard";
import { useOnboardingBrokerFields, useOnboardingBrokerForm } from "./use-onboarding-broker-form";
import { useOnboardingProgress, useOnboardingWorkspace, useOnboardingCompletion } from "./use-onboarding-progress";
import { useOnboardingUpgrade } from "./use-onboarding-upgrade";
import { useCloudPromptsActive, useOnboardingUpgradeEnabled } from "../../plugins/cloud-prompts";
import { getPluginManager } from "../../plugins/marketplace/store";

export { keyReachesPastOnboardingModal } from "./onboarding-keyboard";

interface OnboardingWizardProps {
  pluginRegistry: PluginRegistry;
  importBrokerPositions: AppBrokerImportRuntime["importBrokerPositions"];
  onComplete: (config: AppConfig) => void | Promise<void>;
  onCoachRowsChange?: (rows: number) => void;
}

/** The Desks card's terminal width; a narrower window clamps it, and the rows fit what is left. */
const DESKS_CARD_WIDTH = 68;
/** "Which tickers do you follow?" is the Desks card with a search field over its list. */
const TICKERS_CARD_HEIGHT = 20;
/** The most rows the plan step's terminal card takes; it is drawn shorter when its list leaves rows over. */
const PLAN_STEP_ROWS = 28;
/** One funnel milestone per stage the user reaches; the account step reports sign-in itself. */
const STAGE_ACTIVITY: Partial<Record<OnboardingStage, ResearchActivity>> = {
  portfolio: "onboarding_started",
  research: "onboarding_research_opened",
  account: "onboarding_account_viewed",
  upgrade: "onboarding_pro_viewed",
};
/**
 * A card button's letter key, shown only while no field is being typed in: in a field the letter is
 * typed (the Skip button's `s` went into the Ticker field), and it acts on the card once Esc leaves the field.
 */
function cardKey(key: string, editingField: boolean): string | undefined {
  return editingField && key.length === 1 ? undefined : key;
}

/** Every pane of every desk, by instance id. */
function paneIdsOf(config: AppConfig): Set<string> {
  return new Set([config.layout, ...config.layouts.map((saved) => saved.layout)]
    .flatMap((layout) => layout.instances.map((instance) => instance.instanceId)));
}

/** Whether the workspace coach steps aside: while a pane opened after it is open, as it does while Help has focus. */
function coachStepsAside(shownWith: ReadonlySet<string> | null, config: AppConfig): boolean {
  if (!shownWith) return false;
  for (const id of paneIdsOf(config)) if (!shownWith.has(id)) return true;
  return false;
}

function useCoachStepsAside(config: AppConfig, stage: OnboardingStage): boolean {
  // The panes the coach came up with: the workspace it was built around.
  const [shownWith, setShownWith] = useState<ReadonlySet<string> | null>(null);
  useEffect(() => {
    if (stage !== "research") setShownWith(null);
    else setShownWith((current) => current ?? paneIdsOf(config));
  }, [config, stage]);
  return stage === "research" && coachStepsAside(shownWith, config);
}

export function OnboardingWizard({ pluginRegistry, importBrokerPositions, onComplete, onCoachRowsChange }: OnboardingWizardProps) {
  const language = useAppLanguage();
  const colors = useThemeColors();
  const desktop = useUiCapabilities().nativePaneChrome === true;
  const cloudPrompts = useCloudPromptsActive();
  const onboardingUpgrade = useOnboardingUpgradeEnabled();
  const rendererHost = useRendererHost();
  const commandBarShortcut = useCommandBarShortcut();
  const notificationActionShortcut = useActionShortcut("notification-action");
  const keybindings = useKeybindings();
  const dialogOpen = useDialogState((dialog) => dialog.isOpen);
  const commandBarOpen = useAppSelector((state) => state.commandBarOpen);
  // A pane holding the keyboard (a chat composer, a ticker search): the card's keys are its.
  const inputCaptured = useAppSelector((state) => state.inputCaptured);
  // Whether the last key went to a field: there the card shows no keys, since they type.
  const [typingInField, setTypingInField] = useState(false);
  useBeforeShortcut((event) => setTypingInField(event.targetEditable === true));
  const { width: viewportWidth, height: viewportHeight } = useViewport();
  const dispatch = useAppDispatch();
  const stateRef = useAppStateRef();
  const config = useAppSelector((state) => state.config);
  const progress = getOnboardingProgress(config);
  const stage = progress.stage;
  // A step that closes takes its field with it ("Which tickers do you follow?" closes from its search).
  useEffect(() => setTypingInField(false), [stage]);
  const workspaceBuilt = isOnboardingWorkspaceBuilt(progress);
  /** Opened again from Settings: any step can be left, and the first-run funnel is not told. */
  const rerun = progress.rerun === true;
  const researchOpenedRef = useRef<string | null>(null);
  /** The stages the user came through, oldest first, for Back to retrace. */
  const visitedRef = useRef<OnboardingStage[]>([]);
  const shownStageRef = useRef(stage);
  const backTargetRef = useRef<OnboardingStage | null>(null);
  useEffect(() => {
    const left = shownStageRef.current;
    if (left === stage) return;
    shownStageRef.current = stage;
    const back = backTargetRef.current === stage;
    backTargetRef.current = null;
    if (!back) visitedRef.current = [...visitedRef.current, left];
  }, [stage]);
  const [editingField, setEditingField] = useState(false);
  /** The added position the keyboard acts on once no field is being typed in. */
  const [positionCursorSymbol, setPositionCursorSymbol] = useState<string | null>(null);
  const inputRef = useRef<InputRenderable>(null);
  const tickersInputRef = useRef<InputRenderable>(null);
  const {
    portfolioSub, setPortfolioSub, portfolioOptionIdx, setPortfolioOptionIdx, brokerValues, setBrokerValues,
    selectedBrokerId, setSelectedBrokerId, brokerFieldIdx, setBrokerFieldIdx, brokerSelectIdx,
    setBrokerSelectIdx, brokerOptions, brokerChoices, activeBrokerFields,
  } = useOnboardingBrokerFields({
    pluginRegistry, language,
  });
  const {
    persistenceError, setPersistenceError, isFinishing, setIsFinishing, progressSaveQueueRef, finishingRef,
    automatedRef, persistProgress, saveProgressInBackground,
  } = useOnboardingProgress({
    stateRef, dispatch,
  });

  // Pro follows sign-in directly unless Gloom Cloud upgrades are suppressed (e.g. HN launch mode or Cloud plugin disabled).
  const account = useOnboardingAccount({
    shown: stage === "account" && cloudPrompts,
    automatedRef,
    nextStep: () => {
      if (!rerun) recordResearchActivity("onboarding_signed_in");
      saveProgressInBackground({
        stage: onboardingUpgrade ? "upgrade" : "ready",
        accountStatus: "signed-in",
      });
    },
    setEditingField,
  });

  const positions = useOnboardingPositions({ pluginRegistry, onFieldEditing: setEditingField });
  const positionCount = positions.positions.length;
  // The cursor rests on the newest row until the keyboard moves it; it only
  // shows once the fields let go of the keyboard.
  const cursorMatch = positions.positions.findIndex((row) => row.symbol === positionCursorSymbol);
  const positionCursorIndex = cursorMatch >= 0 ? cursorMatch : positionCount - 1;
  const selectedPositionSymbol = !editingField && positionCursorIndex >= 0
    ? positions.positions[positionCursorIndex]!.symbol
    : null;

  useEffect(() => {
    const activity = STAGE_ACTIVITY[stage];
    if (activity && !rerun) recordResearchActivity(activity);
  }, [rerun, stage]);

  useEffect(() => {
    if (stage === "portfolio" && positionCount > 0 && !rerun) recordResearchActivity("onboarding_position_added");
  }, [positionCount, rerun, stage]);

  // The portfolio step opens straight into the ticker field.
  useEffect(() => {
    if (stage === "portfolio" && portfolioSub === "positions") setEditingField(true);
  }, [portfolioSub, stage]);
  const {
    chosenDesks, setChosenDesks, deskCursor, setDeskCursor, buildingDesks, continueFromPositions,
    skipPositions, finishDesks, finishTickers, finishPlugins, handleBrokerSynced,
  } = useOnboardingWorkspace({
    stateRef, pluginRegistry, dispatch, positions, setEditingField, saveProgressInBackground, persistProgress,
    setPersistenceError, finishingRef, brokerOptions, selectedBrokerId, setPortfolioSub,
  });
  const tickers = useOnboardingTickers({ pluginRegistry, desks: stage === "tickers" ? progress.desks : undefined });
  const installedPluginIds = useMemo(
    () => (stage === "plugins" ? getInstalledOnboardingPluginIds(pluginRegistry) : new Set<string>()),
    [pluginRegistry, stage],
  );
  const canOfferPlugins = stage === "plugins"
    && hasInstallableOnboardingPlugins(installedPluginIds, getPluginManager() !== null);
  const [chosenPlugins, setChosenPlugins] = useState<string[]>(() => (
    defaultSelectedOnboardingPlugins(getInstalledOnboardingPluginIds(pluginRegistry))
  ));
  const [pluginCursor, setPluginCursor] = useState(0);

  useEffect(() => {
    if (stage !== "plugins") return;
    if (!canOfferPlugins) {
      saveProgressInBackground({ stage: "research" });
      return;
    }
    setChosenPlugins(defaultSelectedOnboardingPlugins(installedPluginIds));
    setPluginCursor(0);
  }, [canOfferPlugins, installedPluginIds, saveProgressInBackground, stage]);

  const {
    isBrokerSyncing,
    isBrokerCommitting,
    brokerSyncError,
    resetBrokerSync,
    syncSelectedBroker,
    connectSignedInBroker,
  } = useOnboardingBrokerSync({
    config,
    brokerOptions,
    brokerValues,
    selectedBrokerId,
    importBrokerPositions,
    getConfig: () => stateRef.current.config,
    createBrokerInstance: (brokerType, label, values) => pluginRegistry.createBrokerInstance(brokerType, label, values),
    enableBrokerInstance: (instanceId) => pluginRegistry.updateBrokerInstance(instanceId, {}, { enabled: true }),
    connectBrokerProfile: (instance) => pluginRegistry.brokers.get(instance.brokerType)?.connect?.(instance) ?? Promise.resolve(),
    onSynced: handleBrokerSynced,
    setEditingField,
    setPortfolioSub,
  });
  const notifySetupSaveFailure = useCallback(() => {
    pluginRegistry.notify({ type: "error", body: t("Could not save your setup.") });
  }, [pluginRegistry]);
  const {
    finish, skipSetup,
  } = useOnboardingCompletion({
    finishingRef, resetBrokerSync, setIsFinishing, setPersistenceError, progressSaveQueueRef, stateRef,
    dispatch, onComplete,
    onSaveFailure: notifySetupSaveFailure,
  });
  const {
    setBrokerFieldValue, chooseBroker, openBrokerConnect, submitBrokerField, continuePortfolio,
    backPortfolio, openBrokerGuide,
  } = useOnboardingBrokerForm({
    selectedBrokerId, activeBrokerFields, brokerFieldIdx, brokerValues, setBrokerSelectIdx, resetBrokerSync,
    setBrokerValues, setSelectedBrokerId, setBrokerFieldIdx, brokerOptions, setEditingField,
    connectSignedInBroker, setPortfolioSub, portfolioOptionIdx, brokerChoices, setPortfolioOptionIdx,
    isBrokerSyncing, syncSelectedBroker, brokerSelectIdx, portfolioSub, continueFromPositions,
    brokerSyncError, rendererHost,
  });

  /** The portfolio step's button Tab put the keyboard on, from its fields; none once a field is typed in again. */
  const [positionsButton, setPositionsButton] = useState<PositionsButton | null>(null);
  useEffect(() => {
    if (editingField || stage !== "portfolio" || portfolioSub !== "positions") setPositionsButton(null);
  }, [editingField, portfolioSub, stage]);
  /** Its buttons that can be pressed now, as they are drawn. */
  const positionsButtons = useMemo((): PositionsButton[] => {
    if (positions.submitting) return [];
    return [
      ...(brokerOptions.length > 0 && positionCount > 0 ? ["broker" as const] : []),
      ...(positionCount === 0 ? ["skip" as const] : []),
      ...(positionCount > 0 || positions.hasDraft ? ["continue" as const] : []),
    ];
  }, [brokerOptions.length, positionCount, positions.hasDraft, positions.submitting]);

  useEffect(() => {
    if (!editingField) return;
    const timer = setTimeout(() => inputRef.current?.focus?.(), 10);
    return () => clearTimeout(timer);
  }, [account.accountFieldIdx, account.accountFieldRequest, account.accountSub, brokerFieldIdx, editingField, portfolioSub, positions.fieldIdx]);

  // "Which tickers do you follow?" opens with the cursor in its search.
  useEffect(() => {
    if (stage !== "tickers") return;
    const timer = setTimeout(() => tickersInputRef.current?.focus?.(), 10);
    return () => clearTimeout(timer);
  }, [stage]);

  useEffect(() => {
    if (stage !== "account") return;
    account.syncExistingAccountSession();
  }, [account.syncExistingAccountSession, stage]);

  useEffect(() => {
    if (stage !== "research" || !progress.tickerSymbol || researchOpenedRef.current === progress.tickerSymbol) return;
    researchOpenedRef.current = progress.tickerSymbol;
    if (!rerun) recordResearchActivity("ticker_saved");
  }, [rerun, stage, progress.tickerSymbol]);
  const movePositionCursor = useCallback((delta: number) => {
    if (positionCursorIndex < 0) return;
    const next = Math.max(0, Math.min(positionCount - 1, positionCursorIndex + delta));
    setPositionCursorSymbol(positions.positions[next]?.symbol ?? null);
  }, [positionCount, positionCursorIndex, positions.positions]);

  /** Removes the row under the cursor; the cursor moves to the row that takes its place. */
  const removePositionAtCursor = useCallback(() => {
    if (!selectedPositionSymbol) return;
    const neighbour = positions.positions[positionCursorIndex + 1] ?? positions.positions[positionCursorIndex - 1];
    setPositionCursorSymbol(neighbour?.symbol ?? null);
    void positions.removePosition(selectedPositionSymbol);
  }, [positionCursorIndex, positions, selectedPositionSymbol]);

  const submitAccountField = useCallback(() => {
    setEditingField(false);
    account.submitAccountField();
  }, [account.submitAccountField]);

  const continueAccount = useCallback(() => {
    // The QR panel owns enter (retry after a denial); approval advances itself.
    if (account.accountSub === "qr") return;
    if (account.accountSub === "signed-in") {
      saveProgressInBackground({
        stage: onboardingUpgrade ? "upgrade" : "ready",
        accountStatus: "signed-in",
      });
      return;
    }
    submitAccountField();
  }, [account.accountSub, onboardingUpgrade, saveProgressInBackground, submitAccountField]);

  // If Cloud is disabled or onboarding upgrades are suppressed, advance past
  // any stored Cloud/upgrade stage straight to ready.
  useEffect(() => {
    if (stage === "account" && !cloudPrompts) {
      saveProgressInBackground({ stage: "ready", accountStatus: progress.accountStatus });
    } else if (stage === "upgrade" && !onboardingUpgrade) {
      saveProgressInBackground({ stage: "ready", accountStatus: progress.accountStatus });
    }
  }, [cloudPrompts, onboardingUpgrade, progress.accountStatus, saveProgressInBackground, stage]);

  // The account step opens on the email form with the cursor in it.
  useEffect(() => {
    if (stage === "account" && (account.accountSub === "signup" || account.accountSub === "login")) setEditingField(true);
  }, [account.accountSub, stage]);

  const focusedPaneId = useAppSelector((state) => state.focusedPaneId);
  const focusedInstance = focusedPaneId
    ? findPaneInstance(config.layout, focusedPaneId)
    : null;
  const helpFocused = focusedInstance?.paneId === "help";
  // The command bar its "Ctrl+P adds more" opens is the card's own next step:
  // the card steps aside while it is open, as for a pane opened after it.
  const coachAside = useCoachStepsAside(config, stage) || (stage === "research" && commandBarOpen);
  const {
    offer, pricing, plan, setPlan, bothPlans, billingInterval, setBillingInterval, planAccess, primaryUpgradeAction, continueFree,
  } = useOnboardingUpgrade({
    stage, progress, saveProgressInBackground, persistProgress,
  });

  const goToSection = useCallback((section: OnboardingSectionId) => {
    if (finishingRef.current || isBrokerCommitting) return;
    setEditingField(false);
    if (section === "portfolio") {
      // Done for good once the workspace is built: picking it again would build it twice.
      if (workspaceBuilt) return;
      setPortfolioSub("positions");
      saveProgressInBackground({ stage: "portfolio" });
      return;
    }
    if (section === "cloud") {
      if (!cloudPrompts) return;
      saveProgressInBackground({ stage: "account" });
      return;
    }
    if (onboardingUpgrade && planAccess.signedIn) {
      saveProgressInBackground({ stage: "upgrade", accountStatus: "signed-in" });
    }
  }, [cloudPrompts, isBrokerCommitting, onboardingUpgrade, planAccess.signedIn, saveProgressInBackground, workspaceBuilt]);

  /** Back and Esc: to the step the user came from, never one that is done for good. */
  const goBack = useCallback(() => {
    if (finishingRef.current || isBrokerCommitting) return;
    const back = previousOnboardingStage(progress, visitedRef.current, { pro: planAccess.hasLiveAccess });
    if (!back) return;
    visitedRef.current = back.visited;
    backTargetRef.current = back.stage;
    setEditingField(false);
    if (back.stage === "portfolio") setPortfolioSub("positions");
    saveProgressInBackground({ stage: back.stage });
  }, [isBrokerCommitting, planAccess.hasLiveAccess, progress, saveProgressInBackground]);

  const sectionAvailability: Partial<Record<OnboardingSectionId, boolean>> = {
    portfolio: !isBrokerCommitting && !workspaceBuilt,
    // The workspace is built when the desks (and the tickers after them) are picked, so those steps come first.
    cloud: cloudPrompts && !isBrokerCommitting && stage !== "desks" && stage !== "tickers" && stage !== "plugins"
      && (stage === "account" || stage === "upgrade" || stage === "ready" || !!progress.tickerSymbol),
    // Never from "Which tickers do you follow?": the workspace is built once it closes.
    pro: onboardingUpgrade && !isBrokerCommitting && stage !== "tickers" && stage !== "plugins" && planAccess.signedIn && (
      stage === "upgrade"
      || stage === "ready"
      || progress.accountStatus === "signed-in"
    ),
  };
  const togglePlan = useMemo(
    () => bothPlans ? () => setPlan((current) => current === "plus" ? "pro" : "plus") : null,
    [bothPlans, setPlan],
  );
  // Enter inside every form is handled once, by the shortcut below: the
  // fields deliberately get no onSubmit, because the host input fires it in
  // the same keystroke and the two paths used to submit twice.
  useOnboardingKeyboard({
    stage, progress, account, helpFocused, editingField, isBrokerCommitting, planAccess, continueFree,
    finish, sectionAvailability, goToSection, portfolioSub, positions, setEditingField, positionCount,
    continueFromPositions, skipPositions, openBrokerConnect, movePositionCursor, removePositionAtCursor, submitBrokerField,
    submitAccountField, backPortfolio, continuePortfolio, setPortfolioOptionIdx, activeBrokerFields,
    brokerFieldIdx, setBrokerSelectIdx, brokerChoices, openBrokerGuide, chosenDesks, finishDesks,
    setDeskCursor, deskCursor, setChosenDesks, continueAccount, skipSetup, primaryUpgradeAction,
    setBillingInterval, togglePlan, keybindings, dialogOpen, commandBarOpen, saveProgressInBackground, goBack, coachAside,
    inputCaptured, positionsButtons, positionsButton, setPositionsButton, tickers, finishTickers,
    chosenPlugins, setChosenPlugins, pluginCursor, setPluginCursor, installedPluginIds, finishPlugins,
    buildingWorkspace: buildingDesks, cloudPrompts,
  });

  const coachKeysHidden = inputCaptured || typingInField;
  const activePositionsButton = editingField ? null : positionsButton;
  const coachVisible = stage === "research" && !helpFocused && !coachAside;
  const coachRows = coachVisible ? onboardingCoachRows(viewportHeight) : 0;

  useEffect(() => {
    onCoachRowsChange?.(coachRows);
  }, [coachRows, onCoachRowsChange]);

  useEffect(() => () => {
    onCoachRowsChange?.(0);
  }, [onCoachRowsChange]);

  if (helpFocused || coachAside) {
    return null;
  }

  if (stage === "research") {
    const ticker = progress.tickerSymbol ?? t("your company");
    return <OnboardingCoach step={t("YOUR WORKSPACE")}
      title={tf("Built around {ticker}", { ticker })}
      actions={<>
        {/* Each button shows its key, as Connect shows Alt+Enter; the in-flow
            top band never covers pane content at any terminal size. Esc puts it
            away as it closes any card; the notification dismiss key and F10 do too.
            In a field, or with a pane holding the keyboard, the keys are the field's:
            the band shows none. */}
        <OnboardingButton
          label="Keep exploring"
          variant={cloudPrompts ? "ghost" : "primary"}
          compact={!desktop}
          shortcut={!desktop && !coachKeysHidden ? "Esc" : undefined}
          title={desktop ? `${t("Keep exploring")} (Esc)` : undefined}
          onPress={() => { void finish(); }}
        />
        {cloudPrompts ? (
          <OnboardingButton
            label="Connect free Cloud"
            variant="primary"
            compact={!desktop}
            shortcut={!coachKeysHidden && notificationActionShortcut || undefined}
            onPress={() => saveProgressInBackground({ stage: "account" })}
          />
        ) : null}
      </>}>
      {/* A skipped "What do you hold?" leaves no holdings to draw: the band names what is there. */}
      <Text fg={colors.textDim} wrapMode="none" truncate>{tf(progress.positionsImported === 0
        ? progress.desks?.length
          ? "A watchlist, the top news, and {ticker} charted. Your desks are tabs at the bottom; {shortcut} adds more."
          : "A watchlist, the top news, and {ticker} charted. Every pane moves; {shortcut} adds more."
        : progress.desks?.length
          ? "Your holdings as a heatmap, a watchlist, and {ticker} charted. Your desks are tabs at the bottom; {shortcut} adds more."
          : "Your holdings as a heatmap, a watchlist, and {ticker} charted. Every pane moves; {shortcut} adds more.", {
        ticker,
        shortcut: commandBarShortcut,
      })}</Text>
    </OnboardingCoach>;
  }

  // A save error under a card, wrapped in the terminal at the words its height counted, so the card holds it.
  const renderCard = ({
    width,
    height,
    desktopWidth,
    active,
    dismissDisabled,
    showDismiss,
    dismissShortcut,
    step,
    title,
    titleSuffix,
    description,
    compact,
    errorColumns,
    afterError,
    actionsHint,
    actions,
    children,
  }: {
    width: number;
    height: number;
    desktopWidth?: string;
    active: OnboardingSectionId;
    dismissDisabled?: boolean;
    showDismiss?: boolean;
    dismissShortcut?: string;
    step: string;
    title: string;
    titleSuffix?: string;
    description?: string;
    compact?: boolean;
    errorColumns?: number;
    afterError?: ReactNode;
    actionsHint?: ReactNode;
    actions: ReactNode;
    children?: ReactNode;
  }) => {
    // The description wraps at the card's content width; a narrow window wraps it onto more rows than the step's
    // height counted, and the card grows by them.
    const cardColumns = terminalCardSize({ width: viewportWidth, height: viewportHeight }, width, height).width - TERMINAL_CARD_INSET.columns;
    const descriptionRows = desktop ? 0 : onboardingDescriptionExtraRows(description, cardColumns, compact);
    return <OnboardingModal width={width} height={height + descriptionRows} desktopWidth={desktopWidth}>
      <OnboardingHeader
        active={active}
        available={sectionAvailability}
        onNavigate={goToSection}
        onDismiss={skipSetup}
        dismissing={isFinishing}
        dismissDisabled={dismissDisabled}
        showDismiss={showDismiss}
        dismissShortcut={dismissShortcut}
      />
      <OnboardingTitle
        step={desktop ? undefined : step}
        title={title}
        titleSuffix={titleSuffix}
        description={description}
        compact={compact}
        {...desktop ? {} : { columns: Math.max(8, cardColumns) }}
      />
      {children}
      {persistenceError ? (
        desktop || errorColumns === undefined
          ? <Text fg={colors.negative} wrapText style={desktop ? { marginTop: 10 } : undefined}>{persistenceError}</Text>
          : <Prose text={persistenceError} width={errorColumns} figures={false} color={colors.negative} />
      ) : null}
      {afterError}
      <OnboardingActions hint={actionsHint}>{actions}</OnboardingActions>
    </OnboardingModal>;
  };

  if (stage === "portfolio") {
    const selectedBroker = selectedBrokerId
      ? brokerOptions.find((option) => option.id === selectedBrokerId)
      : null;
    const selectedBrokerName = selectedBroker?.name;
    // What do you hold? is as tall as what it holds: the fields, the rows listed so far and an error, never rows kept empty for later ones.
    const positionsColumns = terminalCardSize({ width: viewportWidth, height: viewportHeight }, 76, 22).width - TERMINAL_CARD_INSET.columns;
    const portfolioModalHeight = portfolioSub === "positions"
      ? TERMINAL_CARD_INSET.rows + 4 + tuiPositionsPanelRows(positions, editingField, positionsColumns)
        + (persistenceError ? wrapTextLines(persistenceError, Math.max(8, positionsColumns)).length : 0)
      : portfolioSub === "choose"
        ? 16
        : portfolioSub === "broker-setup"
          ? 21
          : portfolioSub === "broker-sync"
            ? 14
            : 20;
    const title = portfolioSub === "positions"
      ? t("What do you hold?")
      : portfolioSub === "choose"
        ? t("Connect a broker")
        : selectedBrokerName
          ? tf("Connect {broker}", { broker: selectedBrokerName })
          : t("Set up a portfolio");
    // A signed-in broker keeps its credentials with the broker, so the line is left out.
    const description = portfolioSub === "positions"
      ? undefined
      : portfolioSub === "choose"
        ? brokerOptions.some((option) => option.signedIn) ? undefined : t("Credentials stay on this device.")
        : selectedBroker?.signedIn
          ? undefined
          : t("Enter the connection details for this broker. Credentials stay on this device.");
    return renderCard({
      width: 76,
      height: portfolioModalHeight,
      desktopWidth: "min(620px, 100%)",
      active: "portfolio",
      dismissDisabled: isBrokerCommitting,
      // The first run needs a holding; a run from Settings can be left as it was.
      showDismiss: rerun,
      step: t("PORTFOLIO"),
      title,
      description,
      errorColumns: positionsColumns,
      actionsHint: portfolioSub === "positions" && desktop
        // The step needs one ticker; once it has one, more can be added later.
        ? positionCount === 0 ? t("Add one ticker to continue.") : tf("Later: {shortcut}, then AP.", { shortcut: commandBarShortcut })
        : undefined,
      children: (
        <Box minHeight={0}>
          <PortfolioStep
            sub={portfolioSub}
            positions={positions}
            positionsInputRef={inputRef}
            positionsEditing={editingField}
            selectedPositionSymbol={selectedPositionSymbol}
            commandBarShortcut={commandBarShortcut}
            positionsColumns={positionsColumns}
            choices={brokerChoices}
            optionIdx={portfolioOptionIdx}
            onOptionSelect={setPortfolioOptionIdx}
            onOptionActivate={chooseBroker}
            selectedBrokerId={selectedBrokerId}
            brokerFields={activeBrokerFields}
            brokerFieldIdx={brokerFieldIdx}
            brokerSelectIdx={brokerSelectIdx}
            onBrokerSelect={setBrokerSelectIdx}
            brokerValues={brokerValues}
            onBrokerFieldChange={setBrokerFieldValue}
            editing={editingField}
            inputRef={inputRef}
            brokerSyncing={isBrokerSyncing}
            brokerSyncError={brokerSyncError}
          />
        </Box>
      ),
      actions: portfolioSub === "positions" ? (
        <>
          {brokerOptions.length > 0 && positionCount > 0 ? (
            <OnboardingButton
              label="Connect a broker"
              variant="ghost"
              shortcut={cardKey(CONNECT_BROKER_KEY, editingField)}
              active={activePositionsButton === "broker"}
              onPress={openBrokerConnect}
            />
          ) : null}
          {/* Holding nothing yet, the step can be left as the Desks step can. */}
          {positionCount === 0 ? (
            <OnboardingButton
              label="Skip"
              variant="ghost"
              // The key that presses it, in the Ticker field or not: Esc on the first run (s still skips outside
              // the field, and F10 anywhere). From Settings Esc only leaves the field, so there it shows none.
              shortcut={positionsSkipKey({ editingField, rerun, desktop })}
              active={activePositionsButton === "skip"}
              disabled={positions.submitting}
              onPress={skipPositions}
            />
          ) : null}
          <OnboardingButton
            label="Continue"
            variant="primary"
            shortcut={CONTINUE_KEY}
            active={activePositionsButton === "continue"}
            // A typed ticker is added on the way: Continue never does nothing beside a filled row.
            disabled={(positionCount === 0 && !positions.hasDraft) || positions.submitting}
            onPress={continueFromPositions}
          />
        </>
      ) : (
        <>
          <OnboardingButton label="Back" variant="ghost" shortcut={BACK_KEY} disabled={isBrokerCommitting} onPress={backPortfolio} />
          {!desktop || portfolioSub !== "choose" ? (
            <OnboardingButton
              label={portfolioSub === "broker-sync" ? (isBrokerSyncing ? t("Importing...") : t("Retry")) : t("Continue")}
              variant="primary"
              shortcut={CONTINUE_KEY}
              disabled={isBrokerSyncing}
              onPress={continuePortfolio}
            />
          ) : null}
        </>
      ),
    });
  }

  if (stage === "desks") {
    const desksColumns = terminalCardSize({ width: viewportWidth, height: viewportHeight }, DESKS_CARD_WIDTH, 18).width - TERMINAL_CARD_INSET.columns;
    // A save error names the file, so it usually takes two rows; the card grows by what it wraps to.
    const errorRows = persistenceError ? wrapTextLines(persistenceError, Math.max(8, desksColumns)).length : 0;
    return renderCard({
      width: DESKS_CARD_WIDTH,
      height: 18 + errorRows,
      active: "portfolio",
      dismissDisabled: buildingDesks,
      showDismiss: rerun,
      step: t("DESKS"),
      title: t("What do you trade most?"),
      // A line of its own: the picks guide the workspace, they do not limit it.
      description: `${t("Pick up to 3; each adds a ready-made tab.")}\n${t("Everything else is one search away.")}`,
      errorColumns: desksColumns,
      children: (
        <DesksStep
          chosen={chosenDesks}
          cursor={deskCursor}
          onCursor={setDeskCursor}
          onToggle={(key) => setChosenDesks((current) => toggleDeskChoice(current, key))}
          width={desksColumns}
        />
      ),
      actions: (
        <>
          <OnboardingButton label="Skip" variant="ghost" shortcut={rerun || desktop ? SKIP_DESKS_KEY : SKIP_KEY} disabled={buildingDesks} onPress={() => finishDesks([])} />
          <OnboardingButton label="Continue" variant="primary" shortcut={CONTINUE_KEY} disabled={chosenDesks.length === 0 || buildingDesks} onPress={() => finishDesks(chosenDesks)} />
        </>
      ),
    });
  }

  if (stage === "tickers") {
    const tickersColumns = terminalCardSize({ width: viewportWidth, height: viewportHeight }, DESKS_CARD_WIDTH, TICKERS_CARD_HEIGHT).width - TERMINAL_CARD_INSET.columns;
    const errorRows = persistenceError ? wrapTextLines(persistenceError, Math.max(1, tickersColumns)).length : 0;
    return renderCard({
      width: DESKS_CARD_WIDTH,
      height: TICKERS_CARD_HEIGHT + errorRows,
      active: "portfolio",
      dismissDisabled: buildingDesks,
      showDismiss: rerun,
      step: t("TICKERS"),
      title: t("Which tickers do you follow?"),
      description: t("Pick up to 3 for your watchlist."),
      children: <TickersStep state={tickers} inputRef={tickersInputRef} width={tickersColumns} />,
      actions: (
        <>
          <OnboardingButton label="Skip" variant="ghost" shortcut={SKIP_TICKERS_KEY} disabled={buildingDesks} onPress={() => finishTickers([], true)} />
          <OnboardingButton label="Continue" variant="primary" shortcut={CONTINUE_KEY} disabled={tickers.picks.length === 0 || buildingDesks} onPress={() => finishTickers(tickers.picks, false)} />
        </>
      ),
    });
  }

  if (stage === "plugins") {
    if (!canOfferPlugins) return null;
    const pluginsCardHeight = 13 + ONBOARDING_RECOMMENDED_PLUGINS.length;
    const pluginsColumns = terminalCardSize({ width: viewportWidth, height: viewportHeight }, DESKS_CARD_WIDTH, pluginsCardHeight).width - TERMINAL_CARD_INSET.columns;
    const errorRows = persistenceError ? wrapTextLines(persistenceError, Math.max(8, pluginsColumns)).length : 0;
    return renderCard({
      width: DESKS_CARD_WIDTH,
      height: pluginsCardHeight + errorRows,
      desktopWidth: "min(620px, 100%)",
      active: "portfolio",
      showDismiss: rerun,
      step: t("PLUGINS"),
      title: t("Add official plugins"),
      description: `${t("Preselected packs install in the background while you explore.")}\n${t("Uncheck any you do not need, or manage them later with PLUGINS.")}`,
      errorColumns: pluginsColumns,
      actionsHint: desktop
        ? chosenPlugins.length > 0
          ? tf("{count} selected, installs in background.", { count: chosenPlugins.length })
          : t("None selected.")
        : undefined,
      children: (
        <PluginsStep
          chosen={chosenPlugins}
          installedIds={installedPluginIds}
          cursor={pluginCursor}
          onCursor={setPluginCursor}
          onToggle={(id) => setChosenPlugins((current) => toggleOnboardingPlugin(current, id, installedPluginIds))}
          width={pluginsColumns}
        />
      ),
      actions: (
        <>
          <OnboardingButton label="Skip" variant="ghost" shortcut={rerun || desktop ? SKIP_PLUGINS_KEY : SKIP_KEY} onPress={() => finishPlugins([])} />
          <OnboardingButton
            label={chosenPlugins.length > 0 ? "Install & continue" : "Continue"}
            variant="primary"
            shortcut={CONTINUE_KEY}
            onPress={() => finishPlugins(chosenPlugins)}
          />
        </>
      ),
    });
  }

  if (stage === "account") {
    if (!cloudPrompts) return null;
    const accountActionLabel = account.accountSub === "signed-in"
      ? onboardingUpgrade ? t("See plans") : t("Continue")
      : account.accountSub === "login"
        ? t("Log in")
        : t("Continue");
    const accountTitle = account.accountSub === "signup"
      ? t("Connect Gloom Cloud")
      : account.accountSub === "login"
        ? t("Log in")
        : account.accountSub === "qr"
          ? t("Continue in browser")
          : t("Connected");
    const accountDescription = account.accountSub === "qr"
      ? t("Open the sign-in link, or scan the code with your phone.")
      : account.accountSub === "signup"
        ? t("Gloom Cloud adds the data layer: quotes, news, filings and Ask Gloom, synced to every device. Free account.")
        : account.accountSub === "login"
          ? t("Enter the password for this account.")
          : onboardingUpgrade
            ? t("Next: real-time data.")
            : t("Your account is connected.");
    const accountStatusRows = account.accountSubmitting || account.accountValidationError || account.accountSubmitError
      ? 1
      : 0;
    // The QR grid is the tallest thing this wizard ever shows; DeviceSignInPanel
    // degrades to the code plus URL when the terminal cannot give it these rows.
    const accountModalHeight = account.accountSub === "qr"
      ? 32
      : account.accountSub === "signed-in"
        ? 12
        : 17 + (account.accountFieldIdx > 0 ? 2 : 0) + accountStatusRows;
    const browserSignIn = account.accountSub === "signup" || account.accountSub === "login";
    // OnboardingModal clamps the card to the viewport, so the panel has to size
    // off the clamped height or the QR overflows a short terminal.
    const accountPanelHeight = Math.max(4, Math.min(accountModalHeight, viewportHeight - 2) - 9);
    return renderCard({
      width: 68,
      height: accountModalHeight,
      active: "cloud",
      dismissShortcut: cardKey(SKIP_SETUP_KEY, editingField),
      step: t("GLOOM CLOUD"),
      title: accountTitle,
      description: accountDescription,
      children: (
        <Box minHeight={0}>
          <AccountStep
            sub={account.accountSub}
            email={account.accountEmail}
            password={account.accountPassword}
            fieldIdx={account.accountFieldIdx}
            editing={editingField}
            inputRef={inputRef}
            submitting={account.accountSubmitting}
            submitError={account.accountSubmitError}
            validationError={account.accountValidationError}
            outcome={account.accountOutcome}
            onEmailChange={account.setAccountEmail}
            onPasswordChange={account.setAccountPassword}
            onFieldFocus={account.focusAccountField}
            onQrApproved={account.completeQrSignIn}
            height={accountPanelHeight}
          />
        </Box>
      ),
      afterError: !desktop && browserSignIn ? (
        <Box height={1}>
          <Text fg={colors.textMuted}>{editingField
            ? t("Esc, then b: sign in with the browser instead")
            : t("b: sign in with the browser instead")}</Text>
        </Box>
      ) : null,
      actionsHint: desktop && browserSignIn ? (
        <Button label="Sign in with the browser instead" variant="plain" compact shortcut={cardKey(BROWSER_SIGN_IN_KEY, editingField)} onPress={account.beginQrSignIn} />
      ) : undefined,
      actions: (
        <>
          <OnboardingButton
            label="Back"
            variant="ghost"
            shortcut={BACK_KEY}
            onPress={account.accountSub === "qr" || account.accountSub === "login" ? account.returnToAccountForm : goBack}
          />
          {account.accountSub !== "qr" ? (
            <OnboardingButton label={accountActionLabel} variant="primary" shortcut={CONTINUE_KEY} disabled={account.accountSubmitting} onPress={continueAccount} />
          ) : null}
        </>
      ),
    });
  }

  if (stage === "upgrade") {
    if (!onboardingUpgrade) return null;
    const stepCopy = proStepCopy(offer);
    const onPlus = planAccess.tier === "plus";
    // An account that has a plan sees what it has; the rest pick between the two.
    const selling = !planAccess.hasLiveAccess;
    const shownPlan = selling ? plan : onPlus ? "plus" : "pro";
    const primaryLabel = selling ? stepCopy.confirmLabel : onPlus ? t("Continue with Plus") : t("Continue with Pro");
    const monthsFree = monthsFreeYearly(pricing, plan);
    const yearlyLabel = monthsFree > 0 ? tf("Yearly, {months} months free", { months: monthsFree }) : t("Yearly");
    const note = selling ? stepCopy.note : t("This account already has real-time Cloud data.");
    // The upgrade sheet's own lines for the plan, so setup and the sheet say one thing.
    const featuresOf = (listed: PaidCloudPlan) => planFeatureRows(listed).map((feature) => ({ title: t(feature.label), description: feature.value }));
    // Every list the step can show: one layout serves them all, so the card keeps its size as the plan changes.
    const lists = selling && bothPlans ? [featuresOf("plus"), featuresOf("pro")] : [featuresOf(shownPlan)];
    const shown = selling && bothPlans && plan === "pro" ? 1 : 0;
    const features = lists[shown]!;
    // The terminal card is clamped to the viewport, so the list gets the rows
    // the card leaves it. The DOM card grows with its content instead.
    const card = terminalCardSize({ width: viewportWidth, height: viewportHeight }, 70, PLAN_STEP_ROWS);
    const cardColumns = card.width - TERMINAL_CARD_INSET.columns;
    const layout = desktop ? null : planProStep({
      rows: card.height - TERMINAL_CARD_INSET.rows,
      columns: cardColumns,
      note,
      controls: selling ? bothPlans ? 2 : 1 : 0,
      error: persistenceError,
      actions: [
        ...(selling ? [terminalButtonColumns({ label: "Keep Free for now", shortcut: KEEP_FREE_KEY })] : []),
        terminalButtonColumns({ label: primaryLabel, shortcut: CONTINUE_KEY }),
      ],
      lists: lists.map((list) => list.map((feature) => feature.description)),
      shown,
    });
    return renderCard({
      width: 70,
      // No taller than its content. The card adds a long note's extra rows itself, which the layout counted too.
      height: layout
        ? TERMINAL_CARD_INSET.rows + layout.rows - onboardingDescriptionExtraRows(note, cardColumns, layout.compact)
        : PLAN_STEP_ROWS,
      active: "pro",
      showDismiss: false,
      step: t("GLOOM CLOUD"),
      title: selling ? planPitch(plan) : onPlus ? t("Plus is active") : t("Pro is active"),
      description: note,
      compact: layout?.compact,
      children: (
        <>
          {selling ? (
            <Box flexDirection="column" style={desktop ? { marginTop: 12, gap: 8 } : undefined} paddingTop={desktop || layout?.compact ? undefined : 1}>
              {bothPlans ? (
                <Box flexDirection="row">
                  <SegmentedControl
                    accessibleLabel="Plan"
                    options={[
                      { label: `Plus ${formatCloudPrice(pricing, billingInterval, "plus")}`, value: "plus" },
                      { label: `Pro ${formatCloudPrice(pricing, billingInterval, "pro")}`, value: "pro" },
                    ]}
                    value={plan}
                    onChange={(value) => setPlan(value === "pro" ? "pro" : "plus")}
                  />
                </Box>
              ) : null}
              <Box flexDirection="row">
                <SegmentedControl
                  accessibleLabel="Billing"
                  options={[
                    { label: t("Monthly"), value: "month" },
                    { label: yearlyLabel, value: "year" },
                  ]}
                  value={billingInterval}
                  onChange={(value) => setBillingInterval(value === "year" ? "year" : "month")}
                  // The card's Left and Right move it on both hosts; Up and Down pick the plan.
                  focused
                />
              </Box>
            </Box>
          ) : null}
          {layout?.gapAbove ? <Box height={1} /> : null}
          {desktop ? (
            // Every list in one cell, only the one picked showing: the card is as tall as the longest and keeps
            // still as the plan changes, as the terminal card does by its rows.
            <Box style={{ display: "grid", marginTop: ONBOARDING_DESKTOP.afterHeader }}>
              {lists.map((list, index) => (
                <Box key={index} flexDirection="column" style={{ gridArea: "1 / 1", gap: 10, visibility: index === shown ? "visible" : "hidden" }}>
                  {list.map((feature) => <OnboardingFeature key={feature.title} {...feature} />)}
                </Box>
              ))}
            </Box>
          ) : (
            <Box flexDirection="column" height={layout?.listRows}>
              {features.map((feature, index) => layout?.featureRows[index] === 0 ? null : (
                <OnboardingFeature key={feature.title} {...feature} rows={layout?.featureRows[index]} />
              ))}
            </Box>
          )}
          {layout?.gapBelow ? <Box height={1} /> : null}
        </>
      ),
      actions: (
        <>
          {selling ? (
            <OnboardingButton label="Keep Free for now" variant="secondary" shortcut={KEEP_FREE_KEY} onPress={continueFree} />
          ) : null}
          <OnboardingButton label={primaryLabel} variant="primary" shortcut={CONTINUE_KEY} onPress={primaryUpgradeAction} />
        </>
      ),
    });
  }

  const readyDescription = progress.tickerSymbol
    ? tf("{ticker} is open. {shortcut}, then AP, adds more.", {
      ticker: progress.tickerSymbol,
      shortcut: commandBarShortcut,
    })
    : cloudPrompts
      ? t("Your local workspace is ready. You can connect Cloud or add a portfolio later.")
      : t("Your local workspace is ready.");

  return renderCard({
    width: 66,
    height: 12,
    active: !cloudPrompts ? "portfolio" : onboardingUpgrade && progress.accountStatus === "signed-in" ? "pro" : "cloud",
    showDismiss: false,
    step: t("READY"),
    title: t("Your workspace is ready"),
    description: readyDescription,
    actions: (
      <>
        <OnboardingButton label="Back" variant="ghost" shortcut={BACK_KEY} onPress={goBack} />
        <OnboardingButton
          label={isFinishing ? "Opening workspace..." : "Start exploring"}
          variant="primary"
          shortcut={CONTINUE_KEY}
          disabled={isFinishing}
          onPress={() => { void finish(); }}
        />
      </>
    ),
  });
}
