import { removalSymbol } from "../../workflow/collection-symbol";
import { getEffectiveThemeId, type AppState } from "../../../../state/app/context";
import { themeKeysDirection } from "../../../../theme/themes";
import type { TickerRecord } from "../../../../types/ticker";
import { isManualPortfolio } from "../../../../portfolio/mutations";
import type { Command } from "../../commands/registry";
import type { ResultItem } from "../../list/model";
import { canRestartToApply, type UpdateProgress } from "../../../../updater";
import { NIGHTLY_CHANNEL_SUMMARY, resolveUpdateChannel } from "../../../../updater/channel";
import { updateFailureReason } from "../../../../updater/failure";
import { packageSwitchSteps } from "../../../../updater/package-switch";
import { getLanguage, t, tf, type AppLanguage } from "../../../../i18n";
import { zhOnlyTemplate, zhOnlyText } from "../../../../i18n/scoped-display";
import { parsePublicTickerKey } from "../../../../utils/exchanges";
import { functionQueryTerms } from "../../../../utils/function-search";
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
  query: string;
  runDirectCommand: (command: Command, arg: string) => void;
  state: AppState;
}

export function createRootCommandItemBuilder({
  activeCollectionId,
  activeTickerData,
  activeTickerSymbol,
  hasPaneSettings,
  query,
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

  function smartLabel(command: Command, language: AppLanguage = getLanguage()): string {
    switch (command.id) {
      case "add-watchlist":
        return activeTickerSymbol ? zhOnlyTemplate("Add {symbol} to Watchlist", { symbol: activeTickerSymbol }, language) : command.label;
      case "remove-watchlist":
        return activeTickerSymbol ? zhOnlyTemplate("Remove {symbol} from Watchlist", {
          symbol: removalSymbol(tickerData, language) ?? activeTickerSymbol,
        }, language) : command.label;
      case "add-portfolio":
        return activeTickerSymbol ? zhOnlyTemplate("Add {symbol} to Portfolio", { symbol: activeTickerSymbol }, language) : command.label;
      case "remove-portfolio":
        return activeTickerSymbol ? zhOnlyTemplate("Remove {symbol} from Portfolio", {
          symbol: removalSymbol(tickerData, language) ?? activeTickerSymbol,
        }, language) : command.label;
      case "set-portfolio-position":
        return activeTickerSymbol ? zhOnlyTemplate("Set Position for {symbol}", { symbol: activeTickerSymbol }, language) : command.label;
      case "open-in-desktop-app":
        return tf("Open {symbol} in Desktop App", { symbol: handoff()?.ticker ?? "" });
      // The row only shows its label, so a downloaded update is announced there,
      // and a failed one with its reason; Enter restarts into the one and retries the other.
      case "check-for-updates":
        if (state.updateProgress?.phase === "ready") return "Update ready, restart to apply";
        if (state.updateProgress?.phase === "error") return failedUpdateLabel(state.updateProgress);
        if (switchSteps) return "Update in PowerShell";
        return command.label;
      default:
        return command.label;
    }
  }

  function smartDetail(command: Command): string {
    switch (command.id) {
      case "add-watchlist": {
        const name = state.config.watchlists.find(
          (entry) => entry.id === targetWatchlistId,
        )?.name;
        return name ? `in "${name}"` : command.description;
      }
      case "remove-watchlist": {
        const names = tickerData?.metadata.watchlists
          .map((id) => state.config.watchlists.find((entry) => entry.id === id)?.name)
          .filter(Boolean);
        return names?.length ? `from "${names.join(", ")}"` : command.description;
      }
      case "add-portfolio": {
        const name = state.config.portfolios.find(
          (entry) => entry.id === targetPortfolioId,
        )?.name;
        return name ? `in "${name}"` : command.description;
      }
      case "remove-portfolio": {
        const names = tickerData?.metadata.portfolios
          .map((id) => state.config.portfolios.find(
            (entry) => entry.id === id && isManualPortfolio(entry),
          )?.name)
          .filter(Boolean);
        return names?.length ? `from "${names.join(", ")}"` : command.description;
      }
      case "set-portfolio-position": {
        const name = state.config.portfolios.find(
          (entry) => entry.id === targetPortfolioId,
        )?.name;
        return name ? `in "${name}"` : command.description;
      }
      case "check-for-updates":
        if (state.updateProgress?.phase === "downloading") {
          return `Downloading v${state.updateAvailable?.version}: ${state.updateProgress.percent ?? 0}%`;
        }
        if (state.updateProgress?.phase === "replacing") return "Installing update";
        if (state.updateProgress?.phase === "ready") return "Update ready, restart to apply";
        if (state.updateProgress?.phase === "done") {
          return state.updateProgress.message ?? "Update ready, restart to apply";
        }
        if (state.updateProgress?.phase === "error") {
          return `${failedUpdateLabel(state.updateProgress)}. ${state.updateProgress.error ?? ""}`.trim();
        }
        if (state.updateCheckInProgress) return "Checking releases now";
        if (state.updateAvailable) {
          return `Latest available: v${state.updateAvailable.version}`;
        }
        if (state.updateNotice) return state.updateNotice;
        return command.description;
      case "header-market":
        return `Currently ${resolveHeaderMarket(state.config.headerMarket, systemTimeZone()).label}`;
      case "base-currency":
        return `Currently ${state.config.baseCurrency}: portfolio totals and values convert into it`;
      case "toggle-value-flashing":
        return state.config.valueFlashingEnabled ? "Currently on" : "Currently off";
      case "toggle-market-colors":
        if (themeKeysDirection(getEffectiveThemeId(state))) return "Applies to other themes: this one keeps its own colors for gains and losses";
        return state.config.marketDirectionColors === "red-up-green-down"
          ? "Currently red up, green down: switch back to the theme's own colors"
          : "Currently the theme's own, green up and red down in most: switch to red up, green down";
      case "toggle-presentation-mode":
        return state.config.presentationMode ? "Currently on" : "Currently off";
      case "toggle-since-last-visit":
        return state.config.sinceLastVisit === false
          ? "Currently off"
          : "Currently on: alerts, earnings and moves in your tickers show above the layout when you come back";
      case "toggle-newest-period":
        return state.config.newestPeriod === "right"
          ? "Currently newest on the right: periods run oldest to newest in FA and every table with a column per period"
          : "Currently newest on the left: periods run newest to oldest in FA and every table with a column per period";
      case "toggle-row-height":
        return state.config.rowHeight === "roomy"
          ? "Currently roomy: switch back to fit more rows"
          : "Currently compact: switch to give every row more room at the same text size";
      case "toggle-crash-reports":
        return state.config.telemetry?.crashReports === false ? "Currently off" : "Currently on";
      case "toggle-usage-counts":
        return state.config.telemetry?.usage === false ? "Currently off" : "Currently on";
      case "release-channel":
        if (resolveUpdateChannel(state.config) === "nightly") return `Currently nightly: ${NIGHTLY_CHANNEL_SUMMARY}`;
        return isPrereleaseVersion(VERSION)
          ? "Currently stable: this nightly build stays until a newer stable release"
          : "Currently stable";
      case "font-size-increase":
      case "font-size-decrease":
        return `Currently ${state.config.fontSize ?? 12}px`;
      default:
        return command.description;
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
      case "toggle-market-colors":
        return state.config.marketDirectionColors === "red-up-green-down" ? "red up" : "theme colors";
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
      case "toggle-market-colors":
        return "settings red up green down gains losses candles price change direction convention chinese china taiwan japan korea colours swap invert";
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

  // Match the same terms as command search. A name can itself contain a verb
  // ("移除科技"), so check whether the security accounts for the entire query.
  const words = functionQueryTerms(query);
  const displaySymbol = removalSymbol(tickerData);
  const security = [activeTickerSymbol, tickerData?.metadata.name, displaySymbol].join(" ").toLowerCase();
  const securityOnly = words.every((word) => security.includes(word));
  const remove = zhOnlyText("Remove").toLowerCase();
  const asksToRemove = words.some((word) => word === "remove" || word.endsWith(remove));

  // Search also matches collection names. In "remove from portfolio AAPL",
  // AAPL may name another portfolio, so only accept complete commands with
  // the security before the collection. Search terms also drop tickers like IN.
  function matchesRemoval(command: Command, label: string): boolean {
    if (securityOnly || !asksToRemove || !activeTickerSymbol) return false;
    const text = query.trim().toLowerCase().replace(/\s+/g, " ");
    if ([label, command.label, zhOnlyText(command.label)].some((form) => text === form.toLowerCase())) return true;

    const kind = command.id === "remove-watchlist" ? "Watchlist" : "Portfolio";
    const englishKind = kind.toLowerCase();
    const localKind = zhOnlyText(kind).toLowerCase();
    const kinds = ["watchlist", "portfolio", zhOnlyText("Watchlist").toLowerCase(), zhOnlyText("Portfolio").toLowerCase()];
    const bareSymbol = parsePublicTickerKey(activeTickerSymbol).symbol;
    for (const name of ["", activeTickerSymbol, bareSymbol, displaySymbol, tickerData?.metadata.name]) {
      if (name == null) continue;
      const target = name.toLowerCase();
      // A collection word inside a name could itself start a collection clause.
      if (target.split(/\s+/).some((word) => kinds.includes(word))) continue;
      const english = target ? `remove ${target}` : "remove";
      const local = target ? `${remove} ${target}` : remove;
      if ([
        english, `${english} from ${englishKind}`, `${english} ${englishKind}`,
        local, `${local} ${localKind}`, `${target} ${remove}`,
      ].includes(text)) return true;
    }
    return false;
  }

  function takesEnter(command: Command, label: string): boolean {
    if (!words.length) return true;
    // "Remove a watchlist" is the description of Delete Watchlist. Neither it
    // nor another destructive fallback should inherit Enter from a skipped row.
    if (command.category === "Danger" && (securityOnly || (words.length === 1 && asksToRemove))) return false;
    switch (command.id) {
      case "remove-watchlist":
      case "remove-portfolio":
        return matchesRemoval(command, label);
      case "delete-watchlist":
      case "delete-portfolio":
        return !asksToRemove && words.some((word) => "delete".startsWith(word) || word.includes(t("Delete").toLowerCase()));
      case "add-watchlist":
      case "add-portfolio":
      case "set-portfolio-position":
        return !securityOnly && !asksToRemove;
      default:
        return true;
    }
  }

  return (command, arg = "") => {
    if (!shouldShow(command)) return null;
    const label = smartLabel(command);
    const translated = t(label);
    // A row drawn in Chinese is found by its English words too.
    const english = smartLabel(command, "en");
    const keywords = [english === label ? "" : english, smartSearchText(command), ...command.keywords ?? []].filter(Boolean).join(" ");
    return {
      id: command.id,
      label,
      detail: smartDetail(command),
      category: command.category,
      kind: "command",
      defaultSelectable: takesEnter(command, label),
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
