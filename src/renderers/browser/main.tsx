/** @jsxImportSource react */
import { setCurrentPluginTarget } from "../../plugins/current-target";
import "../dom/styles.css";
import { createRoot } from "react-dom/client";
import { App } from "../../app";
import { startHereOffer } from "../../app/start-here/use-start-here";
import { loadConfig } from "../../data/config/store";
import { applyLanguageFromConfig } from "../../i18n";
import { setReaderClockZone } from "../../utils/utc-time";
import { getBrowserPlugins } from "../../plugins/catalog-browser";
import { DomErrorBoundary, DomHostProviders } from "../dom/dom-host-providers";
import { installFocusScopeRelease } from "../dom/host/focus-scope";
import { installDomMarketDataFrames } from "../dom/data-frames";
import { webNativeRenderer } from "../dom/native-renderer";
import { releaseBootFrameWhenDrawn, startBootFrameRecorder } from "../dom/boot-frame";
import { BROWSER_STORAGE_KEYS } from "../../data/json-storage";
import { openBrowserResources } from "./resource-db";
import { createBrowserAppServices } from "./app-services";
import {
  installBrowserFetchTransports,
  restoreBrowserCloudSession,
} from "./cloud-transport";
import { loadWebBundledPlugins } from "./bundled-plugins";
import { BROWSER_DATA_DIR, hasSavedBrowserConfig, hasSavedBrowserWorkspaceState, installBrowserConfigStore } from "./config-host";
import { browserRendererHost, browserUiHost } from "./ui-host";
import { tabStorage } from "./tab-storage";
import { installBrowserAppBadgeHost } from "./app-badge-host";
import { isBrowserAppActive } from "./activity";
import { setAppActive } from "../../state/app/activity";
import { createBrowserDeepLinkBridge } from "./deeplink-bridge";
import { initializeBrowserResearchActivity, recordResearchActivity } from "../../api-client/research-activity";
import { flushPendingPersistence } from "../../state/persist-scheduler";
import { cloudSyncController } from "../../sync/controller";
import { loadOfficialPluginIds } from "../../plugins/marketplace/feed";
import { crashReportsEnabled, installCrashReporter, reportCrash } from "../../telemetry/crash-reports";
import {
  browserDoNotTrack,
  describeBrowserOs,
  installWindowCrashListeners,
  readOrCreateBrowserInstallId,
} from "../../telemetry/crash-reports-dom";
import { currentTelemetryConfig } from "../../telemetry/live-config";
import { installUsageCounter, recordRestoredFunctions, usageCountsEnabled } from "../../telemetry/usage-counts";
import { installWindowUsageFlush } from "../../telemetry/usage-counts-dom";
import type { AppConfig } from "../../types/config";
import { logFailure } from "../../utils/log-failure";
import { errorMessage } from "../../utils/errors";
import { apiClient } from "../../api-client";
import { resumeProviderSignIn, takeProviderReturn } from "../../account/provider-sign-in";
import { marketplaceLayoutIdFromSearch } from "../../layout-marketplace/api";
import { paneShareIdFromSearch } from "../../shares/location";

// Declared here rather than sniffed: the desktop view and the hosted browser
// app are both browser contexts but differ in what plugins may do.
setCurrentPluginTarget("web");
installWindowCrashListeners();
installWindowUsageFlush();

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("Missing root element");
const appRootElement = rootElement;
appRootElement.tabIndex = -1;
const root = createRoot(appRootElement);
// The page drew the last session's layout, or the bare shell, before this
// script loaded (dom/boot-frame.ts); it stays until the app has drawn its own.
const releaseBootFrame = releaseBootFrameWhenDrawn(document, appRootElement);
/** How long after the app mounts the launch frame stays at most. */
const BOOT_FRAME_RELEASE_FALLBACK_MS = 4_000;

async function boot(): Promise<void> {
  // Read before anything can save a workspace.
  const savedLayout = hasSavedBrowserConfig();
  const savedWorkspaceState = savedLayout || hasSavedBrowserWorkspaceState();
  // A first visit's workspace fits the window it opens in.
  installBrowserConfigStore(() => ({ width: webNativeRenderer.terminalWidth, height: webNativeRenderer.terminalHeight }));
  let loadedConfig: AppConfig | null = null;
  installCrashReporter({
    surface: "web",
    os: describeBrowserOs(),
    isEnabled: () => !browserDoNotTrack() && crashReportsEnabled(currentTelemetryConfig(loadedConfig)),
    getInstallId: () => readOrCreateBrowserInstallId(),
  });
  installUsageCounter({
    surface: "web",
    os: describeBrowserOs(),
    isEnabled: () => !browserDoNotTrack() && usageCountsEnabled(currentTelemetryConfig(loadedConfig)),
    getInstallId: () => readOrCreateBrowserInstallId(),
    officialPluginIds: loadOfficialPluginIds,
  });
  // A document reload does not unmount React. Flush both config and session
  // timers while localStorage is still available, including background tabs.
  // The last alert checks go to the cloud then too: a hidden page may be discarded without another word.
  const leave = () => {
    Promise.all([flushPendingPersistence(), cloudSyncController.flush()]).catch(logFailure("web", "Could not save as the page was left"));
  };
  window.addEventListener("pagehide", leave);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") leave();
  });
  installBrowserFetchTransports();
  // Read the saved Usage switch before any research activity or attribution.
  const config = await loadConfig(BROWSER_DATA_DIR);
  loadedConfig = config;
  // A shared pane or layout is what its visitor came for.
  const { search } = window.location;
  const startHere = startHereOffer(search, !savedLayout && !paneShareIdFromSearch(search) && !marketplaceLayoutIdFromSearch(search));
  initializeBrowserResearchActivity();
  installFocusScopeRelease();
  installDomMarketDataFrames();
  // Started before the session restore so the plugin modules download while
  // that request is in flight, and awaited before the first render so their
  // panes are registered by the time a saved layout asks for one. A failed
  // module fetch may reload the document, before opening that layout.
  const bundledPlugins = loadWebBundledPlugins().catch(logFailure("web-plugins", "Could not load the bundled plugins", []));
  // The saved copies the panes open on, read while the session is restored.
  const savedResources = openBrowserResources();
  const providerReturn = takeProviderReturn();
  const firstVisit = !savedWorkspaceState && !providerReturn && location.pathname === "/" && !search && !location.hash;
  await restoreBrowserCloudSession({ firstVisit, providerReturn });
  recordResearchActivity("workspace_opened");
  // Back from Google or GitHub signed in: what the account dialog does once an account is in.
  resumeProviderSignIn(apiClient.getCurrentUser(), providerReturn);
  // Nothing was restored on a first visit, only the starter workspace shown.
  if (!savedLayout) recordRestoredFunctions([]);
  applyLanguageFromConfig(config);
  // News times and a footer's saved time read on the zone `config set timezone` names, from the first frame.
  setReaderClockZone(config.timezone);
  const externalPlugins = await bundledPlugins;
  // Its writes join the pending persistence the page flushes when it is hidden or left.
  const resources = await savedResources;
  const deepLinkBridge = createBrowserDeepLinkBridge();
  installBrowserAppBadgeHost();
  setAppActive(isBrowserAppActive());
  root.render(
    <DomErrorBoundary label="Browser renderer crashed" fallback={(error) => (
      <div className="gloom-fatal">
        <h1>Gloom crashed</h1>
        <pre>{errorMessage(error)}</pre>
        <button onClick={() => window.location.reload()}>Reload</button>
      </div>
    )}>
      <DomHostProviders ui={browserUiHost} renderer={browserRendererHost}>
        <App
          config={config}
          servicesFactory={(options) => createBrowserAppServices(options, resources)}
          externalPlugins={externalPlugins}
          plugins={getBrowserPlugins(externalPlugins)}
          desktopDeepLinkBridge={deepLinkBridge}
          updatesEnabled={false}
          setupEnabled={false}
          startHere={startHere}
        />
      </DomHostProviders>
    </DomErrorBoundary>,
  );
  appRootElement.focus({ preventScroll: true });
  // A layout with neither panes nor a status bar has nothing to wait for.
  window.setTimeout(releaseBootFrame, BOOT_FRAME_RELEASE_FALLBACK_MS);
  startBootFrameRecorder({
    doc: document,
    root: appRootElement,
    save: (frame) => {
      try {
        tabStorage().setItem(BROWSER_STORAGE_KEYS.bootFrame, JSON.stringify(frame));
      } catch {
        // Intentional ignore: storage full, blocked or replaced by another tab; the next launch draws the bare shell.
      }
    },
  });
}

void boot().catch((error) => {
  reportCrash(error, { kind: "uncaught" });
  const message = errorMessage(error);
  releaseBootFrame();
  root.render(<div className="gloom-fatal"><h1>Gloom failed to start</h1><pre>{message}</pre></div>);
});
