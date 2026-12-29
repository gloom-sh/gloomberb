import { debugLog } from "../../utils/debug-log";
import { brokerProfileRemovalConfirm } from "../../brokers/remove-profile";
import type { PluginRegistry } from "../../plugins/registry";
import { swapPanes } from "../../layout/pane-manager";
import type { LayoutConfig } from "../../types/config";
import type { CommandBarCollectionWorkflowActions } from "./workflow/collection-actions";
import type { OpenInlineConfirm } from "./routing/confirm";
import { isCollectionCommand, type CollectionCommandId } from "./helpers";
import type { CommandBarPickerRoute } from "./workflow/types";
import type { TickerRecord } from "../../types/ticker";
import type { QuickAddListing } from "../../tickers/collection-listings";
import { zhOnlyTemplate } from "../../i18n/scoped-display";

const log = debugLog.createLogger("command-bar");

function reportCollectionError(error: unknown) {
  log.error("Collection selection failed", { error });
}

export function activatePickerSelectionAction({
  closeAll,
  collectionWorkflowActions,
  executeCollectionCommand,
  layout,
  openInlineConfirm,
  persistLayoutChange,
  pluginRegistry,
  route,
  selectedId,
  setBaseCurrency,
}: {
  closeAll: (options?: { revertThemePreview?: boolean }) => void;
  collectionWorkflowActions: CommandBarCollectionWorkflowActions;
  executeCollectionCommand: (
    commandId: CollectionCommandId,
    rawInput?: string,
    explicitTargetId?: string | null,
    selectedTicker?: TickerRecord,
    directMembership?: boolean,
    listingKey?: string,
    resolvedListing?: QuickAddListing,
    positionOrigin?: object,
  ) => Promise<void>;
  layout: LayoutConfig;
  openInlineConfirm: OpenInlineConfirm;
  persistLayoutChange: (nextLayout: LayoutConfig) => void;
  pluginRegistry: PluginRegistry;
  route: CommandBarPickerRoute;
  selectedId: string;
  /** Sets and saves the base currency, saying so; false when the code is refused. */
  setBaseCurrency: (code: string) => boolean;
}): void {
  const option = route.options.find((entry) => entry.id === selectedId);
  if (!option || option.disabled) return;

  switch (route.pickerId) {
    case "layout-swap": {
      const sourcePaneId = String(route.payload?.sourcePaneId ?? "");
      if (!sourcePaneId) return;
      persistLayoutChange(swapPanes(layout, sourcePaneId, option.id));
      closeAll({ revertThemePreview: false });
      return;
    }
    case "open-watchlist":
      if (pluginRegistry.getPaneTemplatePluginId("new-watchlist-pane") !== "portfolio"
        || !pluginRegistry.getConfig().watchlists.some(list => list.id === option.id)) return;
      void pluginRegistry.createPaneFromTemplateAsync("new-watchlist-pane", { values: { watchlistId: option.id } })
        .then(() => closeAll({ revertThemePreview: false }))
        .catch(reportCollectionError);
      return;
    case "delete-watchlist":
      openInlineConfirm({
        confirmId: "delete-watchlist",
        title: "Delete Watchlist",
        body: [zhOnlyTemplate('Delete "{name}"? Tickers will not be deleted.', { name: option.label })],
        confirmLabel: "Delete Watchlist",
        cancelLabel: "Back",
        tone: "danger",
        onConfirm: async () => {
          await collectionWorkflowActions.deleteWatchlist(option.id);
        },
      });
      return;
    case "delete-portfolio":
      openInlineConfirm({
        confirmId: "delete-portfolio",
        title: "Delete Portfolio",
        body: [zhOnlyTemplate('Delete "{name}"? Tickers will not be deleted.', { name: option.label })],
        confirmLabel: "Delete Portfolio",
        cancelLabel: "Back",
        tone: "danger",
        onConfirm: async () => {
          await collectionWorkflowActions.deletePortfolio(option.id);
        },
      });
      return;
    case "disconnect-broker": {
      // The same confirm as the Brokers pane's, which says when the Gloom account's connection goes too.
      const instance = pluginRegistry.getConfig().brokerInstances.find((entry) => entry.id === option.id);
      if (!instance) return;
      openInlineConfirm(brokerProfileRemovalConfirm(instance, instance.label, collectionWorkflowActions.brokerRemovalOutcome(instance), async () => {
        await collectionWorkflowActions.disconnectBrokerInstance(option.id);
      }));
      return;
    }
    case "base-currency":
      if (setBaseCurrency(option.id)) closeAll({ revertThemePreview: false });
      return;
    case "collection-listing": {
      const { commandId, input, target } = route.payload ?? {};
      if ((commandId !== "add-watchlist" && commandId !== "add-portfolio") || typeof input !== "string") return;
      executeCollectionCommand(commandId, input, typeof target === "string" ? target : null, undefined, false, option.id)
        .catch(reportCollectionError);
      return;
    }
    case "collection-target": {
      const commandId = String(route.payload?.commandId ?? "");
      const symbol = String(route.payload?.symbol ?? "");
      if (!isCollectionCommand(commandId)) return;
      // AP's portfolio picker keeps the listing it was asked for, which its symbol typed again may not read as.
      const ticker = commandId === "add-portfolio" ? route.payload?.ticker as TickerRecord | undefined : undefined;
      const key = route.payload?.listingKey;
      const resolvedListing = route.payload?.resolvedListing as QuickAddListing | undefined;
      const positionOrigin = route.payload?.positionOrigin;
      if (resolvedListing && commandId === "add-portfolio" && !positionOrigin) return;
      executeCollectionCommand(
        commandId,
        symbol,
        option.id,
        ticker,
        false,
        typeof key === "string" ? key : undefined,
        resolvedListing,
        positionOrigin as object | undefined,
      )
        .catch(reportCollectionError);
      return;
    }
    default:
      return;
  }
}
