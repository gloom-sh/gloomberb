import type { AppState } from "../../../../state/app/context";
import type { TickerRecord } from "../../../../types/ticker";
import { isManualPortfolio } from "../../../../portfolio/mutations";
import type { Command } from "../../commands/registry";
import type { ResultItem } from "../../list/model";
import { canRestartToApply, type UpdateProgress } from "../../../../updater";
import { NIGHTLY_CHANNEL_SUMMARY, resolveUpdateChannel } from "../../../../updater/channel";
import { updateFailureReason } from "../../../../updater/failure";
import { packageSwitchSteps } from "../../../../updater/package-switch";
import { getLanguage, t, tf } from "../../../../i18n";
import { zhOnlyTemplate, zhOnlyText } from "../../../../i18n/scoped-display";
import { collectionDisplayName } from "../../../../i18n/workspace-names";
import { isPrereleaseVersion } from "../../../../utils/semver";
import { VERSION } from "../../../../version";
import { resolveHeaderMarket, systemTimeZone } from "../../../../market-data/market/header-market";
import { desktopHandoff, type DesktopHandoff } from "../../../../app/desktop-handoff";

/** "Update failed: download interrupted", as the header says it. */
function failedUpdateLabel(progress: UpdateProgress): string {
  const reason = progress.failure ? t(updateFailureReason(progress.failure)) : (progress.error ?? "").replace(/\s+/g, " ").trim();
  return tf("Update failed: {error}", { error: reason });
}

/** The whole error under the failed update's row, unless the label already says all of it. */
function failedUpdateLines(progress: UpdateProgress): ResultItem["lines"] {
  const error = (progress.error ?? "").replace(/\s+/g, " ").trim();
  if (!progress.failure || !error) return undefined;
  return [{ segments: [{ text: error, emphasis: "muted" }] }];
}

interface RootCommandItemBuilderOptions {
  activeCollectionId: string | null;
  activeTickerData: TickerRecord | null | undefined;
  activeTickerSymbol: string | null;
  hasPaneSettings: (paneId: string) => boolean;
  runDirectCommand: (command: Command, arg: string) => void;
  state: AppState;
}

export function createRootCommandItemBuilder({
  activeCollectionId,
  activeTickerData,
  activeTickerSymbol,
  hasPaneSettings,
  runDirectCommand,
  state,
}: RootCommandItemBuilderOptions): (command: Command, arg?: string) => ResultItem | null {
  const isWatchlistTab = state.config.watchlists.some(
    (entry) => entry.id === activeCollectionId,
  );
  const isPortfolioTab = state.config.portfolios.some(
    (entry) => entry.id === activeCollectionId,
  );
  const manualPortfolios = state.config.portfolios.filter(isManualPortfolio);
  const tickerData = activeTickerData;
  const focusedPaneHasSettings =
    !!state.focusedPaneId && hasPaneSettings(state.focusedPaneId);

  const targetWatchlistId = isWatchlistTab
    ? activeCollectionId
    : state.config.watchlists[0]?.id ?? null;
  const targetPortfolioId = isPortfolioTab
    ? manualPortfolios.find((entry) => entry.id === activeCollectionId)?.id ?? null
    : manualPortfolios[0]?.id ?? null;
  const displayCollectionName = (
    collection: (typeof state.config.watchlists)[number] | (typeof state.config.portfolios)[number],
  ): string => (
    getLanguage() === "zh-CN" ? collectionDisplayName(collection, state.config) : collection.name
  );

  // Read only where the command is offered (the web app, signed in: surface/index.tsx), once for its row.
  let handoffRead: DesktopHandoff | null | undefined;
  const handoff = () => (handoffRead === undefined ? (handoffRead = desktopHandoff(state)) : handoffRead);

  function shouldShow(command: Command): boolean {
    switch (command.id) {
      case "add-watchlist":
        return (
          !!tickerData &&
          !!targetWatchlistId &&
          !tickerData.metadata.watchlists.includes(targetWatchlistId)
        );
      case "remove-watchlist":
        return !!tickerData && tickerData.metadata.watchlists.length > 0;
      case "add-portfolio":
        return !!tickerData && manualPortfolios.length > 0;
      case "remove-portfolio":
        return !!tickerData && tickerData.metadata.portfolios.some((id) =>
          state.config.portfolios.some(
            (entry) => entry.id === id && isManualPortfolio(entry),
          ),
        );
      case "set-portfolio-position":
        return manualPortfolios.length > 0;
      case "disconnect-broker-account":
        return state.config.brokerInstances.length > 0;
      case "delete-watchlist":
        return state.config.watchlists.length > 0;
      case "delete-portfolio":
        return manualPortfolios.length > 0;
      case "pane-settings":
        return focusedPaneHasSettings;
      case "open-in-desktop-app":
        return handoff() !== null;
      default:
        return true;
    }
  }

  /** How a package install on Windows gets the update there is. */
  const switchSteps = state.updateAvailable && !state.updateProgress ? packageSwitchSteps(state.updateAvailable) : null;

  function smartLabel(command: Command): string {
    switch (command.id) {
      case "add-watchlist":
        return activeTickerSymbol ? zhOnlyTemplate("Add {symbol} to Watchlist", { symbol: activeTickerSymbol }) : command.label;
      case "remove-watchlist":
        return activeTickerSymbol ? zhOnlyTemplate("Remove {symbol} from Watchlist", { symbol: activeTickerSymbol }) : command.label;
      case "add-portfolio":
        return activeTickerSymbol ? zhOnlyTemplate("Add {symbol} to Portfolio", { symbol: activeTickerSymbol }) : command.label;
      case "remove-portfolio":
        return activeTickerSymbol ? zhOnlyTemplate("Remove {symbol} from Portfolio", { symbol: activeTickerSymbol }) : command.label;
      case "set-portfolio-position":
        return activeTickerSymbol ? zhOnlyTemplate("Set Position for {symbol}", { symbol: activeTickerSymbol }) : command.label;
      case "open-in-desktop-app":
        return tf("Open {symbol} in Desktop App", { symbol: handoff()?.ticker ?? "" });
      // The row only shows its label, so a downloaded update is announced there,
      // and a failed one with its reason; Enter restarts into the one and retries the other.
      case "check-for-updates":
        if (state.updateProgress?.phase === "ready") return zhOnlyText("Update ready, restart to apply");
        if (state.updateProgress?.phase === "error") return failedUpdateLabel(state.updateProgress);
        if (switchSteps) return zhOnlyText("Update in PowerShell");
        return command.label;
      default:
        return command.label;
    }
  }

  function smartDetail(command: Command): string {
    switch (command.id) {
      case "add-watchlist": {
        const watchlist = state.config.watchlists.find(
          (entry) => entry.id === targetWatchlistId,
        );
        const name = watchlist ? displayCollectionName(watchlist) : undefined;
        return name ? zhOnlyTemplate('in "{name}"', { name }) : command.description;
      }
      case "remove-watchlist": {
        const names = tickerData?.metadata.watchlists
          .flatMap((id) => {
            const entry = state.config.watchlists.find((candidate) => candidate.id === id);
            return entry ? [displayCollectionName(entry)] : [];
          });
        return names?.length ? zhOnlyTemplate('from "{names}"', { names: names.join(", ") }) : command.description;
      }
      case "add-portfolio": {
        const portfolio = state.config.portfolios.find(
          (entry) => entry.id === targetPortfolioId,
        );
        const name = portfolio ? displayCollectionName(portfolio) : undefined;
        return name ? zhOnlyTemplate('in "{name}"', { name }) : command.description;
      }
      case "remove-portfolio": {
        const names = tickerData?.metadata.portfolios
          .flatMap((id) => {
            const entry = state.config.portfolios.find(
              (candidate) => candidate.id === id && isManualPortfolio(candidate),
            );
            return entry ? [displayCollectionName(entry)] : [];
          });
        return names?.length ? zhOnlyTemplate('from "{names}"', { names: names.join(", ") }) : command.description;
      }
      case "set-portfolio-position": {
        const portfolio = state.config.portfolios.find(
          (entry) => entry.id === targetPortfolioId,
        );
        const name = portfolio ? displayCollectionName(portfolio) : undefined;
        return name ? zhOnlyTemplate('in "{name}"', { name }) : command.description;
      }
      case "check-for-updates":
        if (state.updateProgress?.phase === "downloading") {
          return zhOnlyTemplate("Downloading v{version}: {percent}%", {
            version: state.updateAvailable?.version ?? "",
            percent: state.updateProgress.percent ?? 0,
          });
        }
        if (state.updateProgress?.phase === "replacing") return zhOnlyText("Installing update");
        if (state.updateProgress?.phase === "ready") return zhOnlyText("Update ready, restart to apply");
        if (state.updateProgress?.phase === "done") {
          return state.updateProgress.message ?? zhOnlyText("Update ready, restart to apply");
        }
        if (state.updateProgress?.phase === "error") {
          return `${failedUpdateLabel(state.updateProgress)}. ${state.updateProgress.error ?? ""}`.trim();
        }
        if (state.updateCheckInProgress) return zhOnlyText("Checking releases now");
        if (state.updateAvailable) {
          return zhOnlyTemplate("Latest available: v{version}", { version: state.updateAvailable.version });
        }
        if (state.updateNotice) return state.updateNotice;
        return command.description;
      case "header-market":
        return zhOnlyTemplate("Currently {value}", { value: resolveHeaderMarket(state.config.headerMarket, systemTimeZone()).label });
      case "base-currency":
        return zhOnlyTemplate("Currently {value}: portfolio totals and values convert into it", { value: state.config.baseCurrency });
      case "toggle-value-flashing":
        return zhOnlyText(state.config.valueFlashingEnabled ? "Currently on" : "Currently off");
      case "toggle-presentation-mode":
        return zhOnlyText(state.config.presentationMode ? "Currently on" : "Currently off");
      case "toggle-since-last-visit":
        return zhOnlyText(state.config.sinceLastVisit === false
          ? "Currently off"
          : "Currently on: alerts, earnings and moves in your tickers show above the layout when you come back");
      case "toggle-newest-period":
        return zhOnlyText(state.config.newestPeriod === "right"
          ? "Currently newest on the right: periods run oldest to newest in FA and every table with a column per period"
          : "Currently newest on the left: periods run newest to oldest in FA and every table with a column per period");
      case "toggle-row-height":
        return zhOnlyText(state.config.rowHeight === "roomy"
          ? "Currently roomy: switch back to fit more rows"
          : "Currently compact: switch to give every row more room at the same text size");
      case "toggle-crash-reports":
        return zhOnlyText(state.config.telemetry?.crashReports === false ? "Currently off" : "Currently on");
      case "toggle-usage-counts":
        return zhOnlyText(state.config.telemetry?.usage === false ? "Currently off" : "Currently on");
      case "release-channel":
        if (resolveUpdateChannel(state.config) === "nightly") return zhOnlyTemplate("Currently nightly: {summary}", { summary: NIGHTLY_CHANNEL_SUMMARY });
        return zhOnlyText(isPrereleaseVersion(VERSION)
          ? "Currently stable: this nightly build stays until a newer stable release"
          : "Currently stable");
      case "font-size-increase":
      case "font-size-decrease":
        return zhOnlyTemplate("Currently {px}px", { px: state.config.fontSize ?? 12 });
      default:
        return zhOnlyText(command.description);
    }
  }

  /** The shortcut on the right; the telemetry switches show their state there instead. */
  function smartRight(command: Command, arg: string): string | undefined {
    switch (command.id) {
      case "language":
        return arg || command.prefix;
      // The code typed after it, else the one set now.
      case "base-currency":
        return arg.trim().toUpperCase() || state.config.baseCurrency;
      case "toggle-row-height":
        return state.config.rowHeight === "roomy" ? "roomy" : "compact";
      case "toggle-crash-reports":
        return state.config.telemetry?.crashReports === false ? "off" : "on";
      case "toggle-usage-counts":
        return state.config.telemetry?.usage === false ? "off" : "on";
      case "toggle-since-last-visit":
        return state.config.sinceLastVisit === false ? "off" : "on";
      case "toggle-newest-period":
        return state.config.newestPeriod === "right" ? "newest right" : "newest left";
      // Its code stays beside its state: the detail saying it is cut first on a narrow bar.
      case "toggle-value-flashing":
        return `${command.prefix} ${state.config.valueFlashingEnabled ? "on" : "off"}`;
      case "release-channel":
        return resolveUpdateChannel(state.config);
      default:
        return command.prefix || undefined;
    }
  }

  function smartSearchText(command: Command): string {
    switch (command.id) {
      case "set-portfolio-position":
        return "edit position update position modify position manual position portfolio position";
      // "update" is a whole word here so it lands on this command before Set
      // Portfolio Position (whose keywords say "update position") and Release
      // Channel, which keeps the word further back.
      // Ready, failed and a Windows package install rename the row; its own name still finds it.
      case "check-for-updates":
        if (state.updateProgress?.phase === "ready") return "update check for updates restart relaunch";
        if (state.updateProgress?.phase === "error") return "update check for updates retry";
        if (switchSteps) return "update check for updates";
        return "update";
      case "release-channel":
        return "nightly stable beta prerelease update updates channel";
      case "base-currency":
        return "settings currency home currency reporting currency portfolio currency convert totals fx exchange rate usd eur";
      case "run-setup-again":
        return "settings onboarding wizard guide first run start over desks holdings";
      case "toggle-since-last-visit":
        return "settings return strip what changed moves alerts earnings reported since away recap welcome back";
      case "toggle-newest-period":
        return "settings newest oldest latest most recent period periods order reverse flip chronological left right columns fiscal years quarters financial statements ratios fa";
      case "toggle-row-height":
        return "settings density dense compact roomy comfortable spacing taller rows line height padding";
      case "open-in-desktop-app":
        return "desktop app continue hand off handoff native installed mac macos";
      case "quit":
        return "quit exit";
      default:
        return "";
    }
  }

  return (command, arg = "") => {
    if (!shouldShow(command)) return null;
    const label = smartLabel(command);
    const translated = t(label);
    const keywords = [smartSearchText(command), ...command.keywords ?? []].filter(Boolean).join(" ");
    return {
      id: command.id,
      label,
      detail: smartDetail(command),
      category: command.category,
      kind: "command",
      right: smartRight(command, arg),
      shortcutQuery: command.prefix || undefined,
      searchText: translated === label ? keywords : `${translated} ${keywords}`.trim(),
      commandWords: ["new-portfolio", "new-watchlist", "new-window"].includes(command.id) ? ["new"] : undefined,
      ...(command.id === "check-for-updates" && state.updateProgress?.phase === "error"
        ? { lines: failedUpdateLines(state.updateProgress) }
        : command.id === "check-for-updates" && switchSteps
          ? { lines: switchSteps.map((text) => ({ segments: [{ text, emphasis: "muted" as const }] })) }
          : {}),
      // Busy while it checks, downloads or installs; a failed update is retried from here.
      disabled:
        command.id === "check-for-updates" &&
        (state.updateCheckInProgress
          || (!!state.updateProgress && !canRestartToApply(state.updateProgress) && state.updateProgress.phase !== "error")),
      action: () => runDirectCommand(command, arg),
    };
  };
}
