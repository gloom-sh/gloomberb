import Electrobun from "electrobun/bun";
import {
  claimReleaseNotes,
  exportConfig,
  importConfig,
  resetAllData,
  saveConfig,
} from "../../../../data/config/store";
import type { UpdateProgress } from "../../../../updater";
import type {
  DesktopBackendRequestResponse,
  DesktopCoreRequest,
} from "../../shared/protocol";
import { encodeRpcValue } from "../../shared/rpc-codec";
import { logFailure } from "../../../../utils/log-failure";
import { desktopBootFramePath, removeDesktopBootFrame } from "../window/boot-frame";
import { MAIN_WINDOW_RPC_KEY, paneIdFromDetachedRpcKey } from "../window/focus";
import type { DesktopBackend, DesktopRpc } from "./backend";
import { createElectrobunDesktopUpdater } from "./update";
import { updateInstaller } from "./update-install";

const desktopUpdater = createElectrobunDesktopUpdater(Electrobun.Updater, { installer: updateInstaller });

function sendUpdateProgress(rpc: DesktopRpc, progress: UpdateProgress): void {
  try {
    rpc.send["update.progress"]({
      progress: encodeRpcValue(progress) as UpdateProgress,
    });
  } catch (error) {
    console.warn("update progress send failed", error);
  }
}

/** Every window but the main one closes, and the workspace and services go, before the data they read is replaced. */
function closeDesktopSession(backend: DesktopBackend): void {
  backend.closeAllWindows();
  backend.workspace = null;
  backend.teardownServices();
}

export async function handleDesktopBackendRequest(
  backend: DesktopBackend,
  rpc: DesktopRpc,
  request: DesktopCoreRequest,
): Promise<DesktopBackendRequestResponse<DesktopCoreRequest["method"]>> {
  switch (request.method) {
    case "update.check":
      return desktopUpdater.check(
        typeof request.payload.currentVersion === "string" ? request.payload.currentVersion : "",
        request.payload.channel === "nightly" ? "nightly" : "stable",
      );
    case "update.start":
      // The download reports its failures as progress. One that escapes it ends
      // the same way, so the window does not wait on a download that stopped.
      desktopUpdater.download(request.payload.release, (progress) => sendUpdateProgress(rpc, progress)).catch((error: unknown) => {
        logFailure("desktop-update", "Desktop update download failed")(error);
        sendUpdateProgress(rpc, { phase: "error", error: "Desktop update failed" });
      });
      return null;
    case "update.apply":
      // Only the main window offers Restart; a popped-out window never relaunches the app.
      if (paneIdFromDetachedRpcKey(backend.rpcs.getRpcWindowKey(rpc))) return null;
      void desktopUpdater.apply((progress) => sendUpdateProgress(rpc, progress), { channel: backend.updateChannel(), quit: () => backend.quit() });
      return null;
    case "ticker.loadAll": {
      const { tickerRepository } = backend.requireServices();
      return request.payload && typeof request.payload === "object"
        ? tickerRepository.loadAllTickers("snapshot", request.payload.keys)
        : tickerRepository.loadAllTickers(request.payload ?? undefined);
    }
    case "ticker.changesElsewhere":
      return backend.requireServices().tickerRepository.changesElsewhere?.() ?? null;
    case "ticker.takeDeletedElsewhere":
      return backend.requireServices().tickerRepository.takeRowsDeletedElsewhere?.() ?? [];
    case "ticker.stored":
      return await backend.requireServices().tickerRepository.storedTickers?.() ?? { symbols: [], unread: {} };
    case "ticker.load":
      return backend.requireServices().tickerRepository.loadTicker(request.payload.symbol);
    case "ticker.loadMany":
      return backend.requireServices().tickerRepository.loadTickers(request.payload.symbols);
    case "ticker.save":
    case "ticker.delete": {
      if (!backend.rpcs.getRpcWindowKey(rpc)) throw new Error("This window is no longer open.");
      const { tickerRepository } = backend.requireServices();
      if (request.method === "ticker.save") {
        const { ticker, snapshot } = request.payload;
        if (snapshot) {
          return await tickerRepository.saveTicker(ticker, snapshot, () => ({ config: backend.requireConfig() })) ?? null;
        }
        await tickerRepository.saveTicker(ticker);
        return null;
      }
      await tickerRepository.deleteTicker(request.payload.symbol);
      return null;
    }
    case "config.save": {
      const senderKey = backend.rpcs.getRpcWindowKey(rpc);
      if (!senderKey) throw new Error("This window is no longer open.");
      if (request.payload.replaceWorkspace) {
        if (senderKey !== MAIN_WINDOW_RPC_KEY) throw new Error("Only the main window can replace the workspace.");
        await backend.replaceAccountWorkspace(request.payload.config);
        return null;
      }
      const desktopWorkspace = backend.workspace;
      if (desktopWorkspace) {
        // A popped-out window's save counts only for its own pane; a full
        // window's for what it changed, among its own tabs.
        const senderDetachedPaneId = paneIdFromDetachedRpcKey(senderKey);
        await backend.commitDesktopSnapshot(senderDetachedPaneId
          ? desktopWorkspace.replaceConfigFromDetachedPane(senderDetachedPaneId, request.payload.config)
          : desktopWorkspace.replaceConfigFromWindow(senderKey, request.payload.config));
        return null;
      }
      backend.setConfig(request.payload.config);
      await saveConfig(backend.requireConfig());
      return null;
    }
    case "config.claimReleaseNotes":
      return claimReleaseNotes(backend.requireConfig().dataDir, request.payload.version);
    case "config.resetAllData":
      closeDesktopSession(backend);
      // No config, no session: a frame the closing window still sends is dropped.
      backend.config = null;
      removeDesktopBootFrame(desktopBootFramePath());
      await resetAllData(request.payload.dataDir);
      return null;
    case "config.export": {
      // With more than one window, each has only its own tabs: the export is
      // the whole config, every window's tabs included.
      const workspace = backend.workspace;
      const config = workspace && workspace.windowIds().length > 1 ? workspace.getSnapshot().config : request.payload.config;
      await exportConfig(config, request.payload.destPath);
      return null;
    }
    case "config.import": {
      closeDesktopSession(backend);
      await backend.startServices(await importConfig(request.payload.dataDir, request.payload.srcPath));
      backend.stateBroadcaster.sendDesktopState(backend.requireWorkspace().getSnapshot());
      return backend.requireConfig();
    }
    case "session.set":
      backend.requireServices().persistence.sessions.set(
        request.payload.sessionId,
        request.payload.value,
        request.payload.schemaVersion,
      );
      return null;
    case "session.delete":
      backend.requireServices().persistence.sessions.delete(request.payload.sessionId);
      return null;
    default: {
      const exhaustive: never = request;
      throw new Error(`Unknown core backend method: ${String(exhaustive)}`);
    }
  }
}
