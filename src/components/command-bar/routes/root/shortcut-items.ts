import type { SearchTarget } from "../ticker-search/target";
import { removalSymbol } from "../../workflow/collection-symbol";
import { t, tf } from "../../../../i18n";
import { zhOnlyTemplate } from "../../../../i18n/scoped-display";
import { collectionDisplayNameById } from "../../../../i18n/workspace-names";
import type { AppState } from "../../../../state/app/context";
import type {
  CommandDef,
  PaneTemplateCreateOptions,
  PaneTemplateDef,
} from "../../../../types/plugin";
import { isManualPortfolio } from "../../../../portfolio/mutations";
import { normalizeTickerInput } from "../../../../tickers/search";
import {
  getCollectionCommandAction,
  getCollectionCommandKind,
  isCollectionCommand,
} from "../../helpers";
import type { InstrumentRef } from "../../../../market-data/request-types";
import type { ResultItem } from "../../list/model";
import {
  resolvePreferredCollectionTarget,
  resolveSoleCollectionTarget,
} from "../../workflow/ops";
import { companyLabel } from "./ticker-first";
import { shortcutArgument, type parseRootShortcutIntent } from "./shortcuts";
import { recordFunctionOpen } from "../../../../telemetry/usage-counts";

type RootShortcutIntent = ReturnType<typeof parseRootShortcutIntent>;

export type OpenDescription = (query?: string, options?: { forceNewPane?: boolean; tabId?: string }, target?: SearchTarget) => void | Promise<void>;

/** The listing a lookup's symbol names (`NVDA`, `7203:TSE`), for its preview and to warm it. */
export function lookupInstrument(symbol: string): InstrumentRef {
  const [code = symbol, exchange = ""] = symbol.split(":");
  return { symbol: code, exchange, instrument: null };
}

/** Asking for an overview explicitly takes the Overview tab. A bare ticker keeps the current tab. */
export function overviewResult(symbol: string, open: OpenDescription): ResultItem {
  return {
    id: `overview:${symbol}`,
    label: zhOnlyTemplate("{company} overview", { company: companyLabel(symbol) }),
    lookup: "overview",
    detail: `Open Overview for ${symbol}`,
    category: "Panes",
    kind: "action",
    right: `DES ${symbol}`,
    prefetchInstrument: lookupInstrument(symbol),
    action: () => open(symbol, { tabId: "overview" }),
    secondaryAction: () => open(symbol, { tabId: "overview", forceNewPane: true }),
  };
}

interface PaneTemplateItemOptions {
  category?: string;
  createOptions?: PaneTemplateCreateOptions;
  showShortcut?: boolean;
  shortcutExecution?: boolean;
}

interface RootShortcutItemOptions {
  activeCollectionId: string | null;
  activeTickerSymbol: string | null;
  createPaneTemplateItem: (
    template: PaneTemplateDef,
    options?: PaneTemplateItemOptions,
  ) => ResultItem;
  createPluginCommandItem: (
    command: CommandDef,
    options?: { shortcutArg?: string },
  ) => ResultItem;
  executeCollectionCommand: (
    commandId: "add-watchlist" | "add-portfolio" | "remove-watchlist" | "remove-portfolio",
    rawInput?: string,
  ) => void | Promise<void>;
  rootShortcutIntent: RootShortcutIntent;
  runSecurityDescriptionShortcut: OpenDescription;
  state: AppState;
}

export function buildRootShortcutItem({
  activeCollectionId,
  activeTickerSymbol,
  createPaneTemplateItem,
  createPluginCommandItem,
  executeCollectionCommand,
  rootShortcutIntent,
  runSecurityDescriptionShortcut,
  state,
}: RootShortcutItemOptions): ResultItem | null {
  if (rootShortcutIntent.kind === "none") return null;

  if (rootShortcutIntent.source === "pane-template") {
    const arg = shortcutArgument(rootShortcutIntent);
    return createPaneTemplateItem(rootShortcutIntent.template, {
      category: "Panes",
      createOptions: arg ? { arg } : undefined,
      showShortcut: true,
      shortcutExecution: true,
    });
  }

  if (rootShortcutIntent.source === "plugin-command") {
    return createPluginCommandItem(rootShortcutIntent.command, {
      shortcutArg: rootShortcutIntent.argText,
    });
  }

  const { command } = rootShortcutIntent;
  if (command.id === "security-description") {
    if (rootShortcutIntent.plainLanguage) return overviewResult(rootShortcutIntent.argText, runSecurityDescriptionShortcut);
    const inferredSymbol = normalizeTickerInput(activeTickerSymbol, undefined);
    if (!rootShortcutIntent.argText && inferredSymbol) {
      return {
        id: "security-description:inferred",
        label: inferredSymbol,
        detail: `Open security details for ${inferredSymbol}`,
        category: "Search",
        kind: "action",
        right: command.prefix,
        shortcutQuery: command.prefix,
        action: () => {
          void runSecurityDescriptionShortcut(inferredSymbol);
        },
      };
    }
    return null;
  }

  if (!isCollectionCommand(command.id)) return null;

  const manualPortfolios = state.config.portfolios.filter(isManualPortfolio);
  const commandId = command.id;
  const action = getCollectionCommandAction(commandId);
  const kind = getCollectionCommandKind(commandId);
  const displayTicker = normalizeTickerInput(
    activeTickerSymbol,
    rootShortcutIntent.argText,
  );
  const localTicker = displayTicker ? state.tickers.get(displayTicker) ?? null : null;
  const preferredTargetId = commandId === "add-portfolio"
    ? (activeCollectionId && manualPortfolios.some(
      (portfolio) => portfolio.id === activeCollectionId,
    )
      ? activeCollectionId
      : manualPortfolios.length === 1
        ? manualPortfolios[0]!.id
        : null)
    : (
      resolvePreferredCollectionTarget(
        state,
        kind,
        activeCollectionId,
        action,
        localTicker,
      )
      ?? (commandId === "add-watchlist"
        ? resolveSoleCollectionTarget(state, kind, action, localTicker)
        : null)
    );
  const preferredTargetName = collectionDisplayNameById(state.config, preferredTargetId);

  return {
    id: `shortcut:${command.id}:${displayTicker || ""}`,
    label: displayTicker
      ? commandId === "add-watchlist"
        ? tf("Add {symbol} to Watchlist", { symbol: displayTicker })
        : zhOnlyTemplate(action === "add"
          ? kind === "watchlist" ? "Add {symbol} to Watchlist" : "Add {symbol} to Portfolio"
          : kind === "watchlist" ? "Remove {symbol} from Watchlist" : "Remove {symbol} from Portfolio", {
            symbol: action === "remove" ? removalSymbol(localTicker) ?? displayTicker : displayTicker,
          })
      : command.label,
    detail: preferredTargetName
      ? tf(action === "add" ? 'Target "{name}"' : 'Current "{name}"', { name: preferredTargetName })
      : displayTicker
        ? t(kind === "watchlist" ? "Choose a watchlist" : "Choose a portfolio")
        : t("Choose a ticker"),
    category: command.category,
    kind: "command",
    right: command.prefix,
    shortcutQuery: command.prefix,
    action: () => {
      recordFunctionOpen({ shortcut: command.prefix, externalPluginId: null });
      void executeCollectionCommand(
        commandId,
        rootShortcutIntent.argText || undefined,
      );
    },
  };
}
