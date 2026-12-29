import {
  APP_SESSION_ID,
  APP_SESSION_SCHEMA_VERSION,
  reconcileAppSessionSnapshot,
  type AppSessionSnapshot,
} from "../core/state/session-persistence";
import { materializeDetachedLayouts } from "../core/state/app/layout";
import type { SessionStore } from "../data/session-store";
import { DEFAULT_LAYOUT, type AppConfig } from "../types/config";
import { stableStringify } from "../utils/hash";
import { withResearchWorkspace, type WorkspaceScreen } from "../layout/research-workspace";
import type {
  DesktopSharedStateSnapshot,
  DesktopWindowBridge,
} from "../types/desktop-window";
import type {
  CliLaunchConfigResult,
  CliLaunchRequest,
} from "../types/plugin";

type SessionSnapshotReader = Pick<SessionStore, "get">;

interface ResolveInitialAppConfigOptions {
  initialConfig: AppConfig;
  desktopSnapshot?: DesktopSharedStateSnapshot | null;
  hasDesktopWindowBridge: boolean;
  screen?: WorkspaceScreen;
}

interface ResolveCliLaunchConfigOptions<TLaunchState> {
  cliLaunchRequest?: CliLaunchRequest<TLaunchState> | null;
  config: AppConfig;
  terminalWidth: number;
  terminalHeight: number;
}

interface ResolveAppSessionSnapshotOptions<TLaunchState> {
  cliLaunchRequest?: CliLaunchRequest<TLaunchState> | null;
  cliLaunchState: TLaunchState | undefined;
  config: AppConfig;
  desktopSnapshot?: DesktopSharedStateSnapshot | null;
  desktopWindowKind?: DesktopWindowBridge["kind"];
  sessionStore: SessionSnapshotReader;
}

export function resolveInitialAppConfig({
  initialConfig,
  desktopSnapshot = null,
  hasDesktopWindowBridge,
  screen,
}: ResolveInitialAppConfigOptions): AppConfig {
  const base = desktopSnapshot?.config ?? initialConfig;
  const config = hasDesktopWindowBridge ? base : materializeDetachedLayouts(base);
  // A saved setup step (including Run Setup Again) still resumes. A fresh
  // profile starts in Research, with the account and the plans asked over it.
  // Preserve any customized layout.
  if (desktopSnapshot || config.onboardingComplete || config.onboardingProgress) return config;
  const ready = { ...config, onboardingComplete: true };
  const home = config.layouts[0];
  // Desktop saves tab identity, focus and pane state separately from the dock.
  // Replacing an otherwise default Home would lose them on the next launch.
  if (hasDesktopWindowBridge && (home?.id || home?.origin || home?.nameIsDefault === false
    || home?.focusedPaneId || Object.keys(home?.paneState ?? {}).length)) return ready;
  return config.activeLayoutIndex === 0 && home?.name === "Home"
    && stableStringify(JSON.parse(JSON.stringify(config.layout))) === stableStringify(DEFAULT_LAYOUT)
    ? withResearchWorkspace({
      ...config, onboardingComplete: false, onboardingProgress: { version: 1, stage: "account", atLaunch: true },
    }, screen) : ready;
}

export function resolveCliLaunchConfig<TLaunchState = unknown>({
  cliLaunchRequest,
  config,
  terminalWidth,
  terminalHeight,
}: ResolveCliLaunchConfigOptions<TLaunchState>): CliLaunchConfigResult<TLaunchState> {
  if (!cliLaunchRequest) return { config, launchState: undefined };

  return cliLaunchRequest.applyConfig(config, {
    terminalWidth,
    terminalHeight,
  });
}

function readPersistedAppSessionSnapshot(
  sessionStore: SessionSnapshotReader,
): AppSessionSnapshot | null {
  return sessionStore.get<AppSessionSnapshot>(APP_SESSION_ID, APP_SESSION_SCHEMA_VERSION)?.value ?? null;
}

function createDetachedSessionSnapshotFallback(): AppSessionSnapshot {
  return {
    paneState: {},
    focusedPaneId: null,
    statusBarVisible: true,
    openPaneIds: [],
    hydrationTargets: [],
    exchangeCurrencies: [],
    savedAt: Date.now(),
  };
}

function resolveDetachedAppSessionSnapshot(
  config: AppConfig,
  sessionStore: SessionSnapshotReader,
  desktopSnapshot?: DesktopSharedStateSnapshot | null,
): AppSessionSnapshot | null {
  const baseSessionSnapshot = reconcileAppSessionSnapshot(
    config,
    readPersistedAppSessionSnapshot(sessionStore),
  ) ?? createDetachedSessionSnapshotFallback();

  return desktopSnapshot
    ? {
      ...baseSessionSnapshot,
      paneState: desktopSnapshot.paneState,
      focusedPaneId: desktopSnapshot.focusedPaneId,
      statusBarVisible: desktopSnapshot.statusBarVisible,
    }
    : null;
}

export function resolveAppSessionSnapshot<TLaunchState = unknown>({
  cliLaunchRequest,
  cliLaunchState,
  config,
  desktopSnapshot = null,
  desktopWindowKind,
  sessionStore,
}: ResolveAppSessionSnapshotOptions<TLaunchState>): AppSessionSnapshot | null {
  if (desktopWindowKind === "detached") {
    return resolveDetachedAppSessionSnapshot(config, sessionStore, desktopSnapshot);
  }

  const persisted = readPersistedAppSessionSnapshot(sessionStore);
  const reconciled = reconcileAppSessionSnapshot(config, persisted);
  if (!cliLaunchRequest?.applySessionSnapshot) return reconciled;

  return cliLaunchRequest.applySessionSnapshot(config, reconciled, cliLaunchState);
}
