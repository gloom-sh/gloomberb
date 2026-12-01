import Electrobun, { ApplicationMenu, Updater, Utils } from "electrobun/bun";
import { homedir } from "os";
import { debugLog } from "../../../utils/debug-log";
import { setConfigStoreHost } from "../../../data/config/store";
import * as nodeConfigStoreHost from "../../../data/config/store/node";
import { ELECTROBUN_CONTEXT_MENU_ACTION } from "../shared/protocol";
import { contextMenuSelectionMessage } from "./context-menu/click";
import { applicationMenuCommand, createApplicationMenuGate } from "./application-menu/click";
import { DesktopBackend } from "./desktop/backend";
import { startDesktopBackend } from "./desktop/initialization";
import { reapStaleTerminalMedia } from "../../opentui/terminal-media";
import { installProcessCrashListeners } from "../../../telemetry/crash-reports-node";
import { renameLegacyMacApp } from "./desktop/app-name";
import { scheduleDesktopRelaunch } from "./desktop/relaunch";
import { settleInstallerFolder } from "./desktop/installer-folder";
import { ensureInstallRecords } from "./desktop/install-records";
import { runWebviewScriptsOffThread } from "./window/webview-script-thread";

console.log = (...args) => console.error(...args);
console.info = (...args) => console.error(...args);
console.warn = (...args) => console.error(...args);

// The Bun process has no Debug pane. An error logged here, such as a plugin
// that failed to import, would otherwise be invisible outside the view's
// marketplace row; the launcher log is where a desktop user can look.
debugLog.mirrorToConsole({ minLevel: "error" });

setConfigStoreHost(nodeConfigStoreHost);

// Electrobun exits this process on an uncaught exception; the listener goes
// ahead of it and spools the report for the next launch. Nothing is sent
// before the config, and its off switch, has been read.
installProcessCrashListeners();

// Before any window opens: on Windows each message to a window is a script
// whose native call waits on the thread that runs the windows.
runWebviewScriptsOffThread();

// A Windows install from before Electrobun 2 lives in the installer's folder.
// Its last update put this build in Electrobun's folder, the only one
// Electrobun 2 updates: the installer's folder is retired in the background.
void settleInstallerFolder({
  platform: process.platform,
  execPath: process.execPath,
  homeDir: homedir(),
  localAppData: process.env.LOCALAPPDATA,
}).catch((error: unknown) => {
  console.error("[desktop] could not retire the installer's folder", error instanceof Error ? error.message : String(error));
});

// An install from before the rename runs from Gloomberb.app, where its updater
// put this build. It takes the new name and opens again from there before any
// window shows. Anywhere else this returns without touching the disk.
const appRename = await renameLegacyMacApp({
  execPath: process.execPath,
  platform: process.platform,
  homeDir: homedir(),
  pathEnv: process.env.PATH ?? "",
}).catch((error: unknown) => {
  console.error("[desktop] could not give the app its new name", error instanceof Error ? error.message : String(error));
  return null;
});
if (appRename?.kind === "renamed") {
  await scheduleDesktopRelaunch(appRename.bundle);
  Utils.quit();
  // The process is exiting; nothing below may open a window meanwhile.
  await new Promise<never>(() => {});
} else if (appRename?.kind === "skipped") {
  console.error(`[desktop] kept the app's old name: ${appRename.reason}`);
}

// A Mac app that has not updated yet has no folder for Electrobun's install
// records, which its launcher otherwise fails to write at every start. The
// records name the bundle the app runs from, so they are written once it has
// its new name: a Gloomberb.app being renamed above opens again as Gloom.app
// and writes them from there.
void ensureInstallRecords({
  platform: process.platform,
  execPath: process.execPath,
  channel: () => Updater.localInfo.channel(),
  channelRoot: () => Updater.appDataFolder(),
});

function readOpenUrlEvent(event: unknown): unknown {
  const data = event && typeof event === "object" ? (event as { data?: unknown }).data : null;
  return data && typeof data === "object" ? (data as { url?: unknown }).url : undefined;
}

const backend = new DesktopBackend();

Electrobun.events.on("context-menu-clicked", (event: unknown) => {
  const message = contextMenuSelectionMessage(event, ELECTROBUN_CONTEXT_MENU_ACTION);
  if (!message) return;
  backend.selectContextMenuItem(message);
});

// The SDK holds a link that comes before this listener, such as the one that
// started the app, and hands it over now; the backend keeps it until the main
// window can show it.
Electrobun.events.on("open-url", (event: unknown) => {
  backend.openDeepLink(readOpenUrlEvent(event));
});

const applicationMenuMayRun = createApplicationMenuGate();
ApplicationMenu.on("application-menu-clicked", (event: unknown) => {
  const command = applicationMenuCommand(event);
  if (!command || !applicationMenuMayRun(command)) return;
  backend.runApplicationMenuCommand(command);
});

backend.installApplicationMenu();

// The desktop app never starts a terminal player, but it is usually the next
// thing launched after a terminal run left one behind, and until something
// reaps it that player keeps decoding video and flooding the terminal it was
// started from. Cleaning up here is what makes the stray actually die.
reapStaleTerminalMedia();

// The main window opens where it was left on these screens; extra windows
// follow once it has its data (desktop/window-controller.ts).
backend.startWindows();
// The window is loading its view; the services it will ask for start now
// rather than when it asks. Its `init` reports a failure, and retries.
startDesktopBackend(backend).catch((error) => {
  console.error("[desktop] startup failed", error instanceof Error ? error.stack ?? error.message : String(error));
});
