import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { openFormModal } from "../components/form-modal/request";
import { Menu } from "../components/ui/menu";
import { t, tf } from "../i18n";
import { zhOnlyText } from "../i18n/scoped-display";
import { getSharedRegistry, type PluginRegistry } from "../plugins/registry";
import { TICKER_RESEARCH_PANE_ID } from "../types/config";
import {
  contextMenuDivider,
  hasRunnableContextMenuItem,
  type ContextMenuActionItem,
  type ContextMenuContext,
  type ContextMenuDividerItem,
  type ContextMenuItem,
} from "../types/context-menu";
import type { TickerFinancials } from "../types/financials";
import type { TickerRecord } from "../types/ticker";
import { canonicalExchange, canonicalTickerKey } from "../utils/exchanges";
import { savedAbroadForBareSymbol } from "../tickers/search/bare-symbol";
import { useRendererHost, useUiHost, type HostMenuItem } from "./host";
import { dialogAnchorOf } from "./dialog-anchor";
import { useOptionalDialog } from "./dialog";
import { formatShortcutForHost, menuAcceleratorFor, useKeybindings } from "../app/keybindings";
import { errorMessage } from "../utils/errors";
import { displayWidth } from "../utils/format";
import { tableCopyMenuItems, withTableCopyItems } from "./table-copy";
import { RemoteUiScope } from "../remote/semantic-tree";

interface ContextMenuEventLike {
  preventDefault?: () => void;
  stopPropagation?: () => void;
}

interface RightClickSelectionGesture {
  selectedBefore: string;
  startedAt: number;
}

interface ContextMenuController {
  showContextMenu(
    context: ContextMenuContext,
    items: ContextMenuItem[],
    event?: ContextMenuEventLike,
  ): Promise<boolean>;
}

const ContextMenuControllerContext = createContext<ContextMenuController | null>(null);
const noopContextMenuController: ContextMenuController = {
  showContextMenu: async () => false,
};
const EDITABLE_SELECTOR = "input, textarea, [contenteditable='true']";
const MENU_SURFACE_SELECTOR = [
  "[data-gloom-context-menu-surface='true']",
  "[data-gloom-role='pane-header']",
  "[data-gloom-role='pane-action']",
  "[data-gloom-role='pane-close']",
  "[data-gloom-role='pane-restore']",
  "[data-gloom-role='status-bar']",
  "[data-gloom-role='tab-button']",
  // A strip's "+" (a tab's close mark sits inside its tab-button).
  "[data-gloom-role='tab-add']",
].join(", ");

function isDivider(item: ContextMenuItem): item is ContextMenuDividerItem {
  return item.type === "divider";
}

export function compactContextMenuItems(items: ContextMenuItem[]): ContextMenuItem[] {
  const result: ContextMenuItem[] = [];
  for (const item of items) {
    if (isDivider(item)) {
      if (result.length === 0 || isDivider(result[result.length - 1]!)) continue;
      result.push(item);
      continue;
    }
    if (item.hidden === true) continue;
    const nextItem = item.type === "normal" || item.type == null
      ? {
        ...item,
        submenu: item.submenu ? compactContextMenuItems(item.submenu) : undefined,
      }
      : item;
    if (nextItem.type !== "role" && nextItem.submenu && !hasRunnableContextMenuItem(nextItem.submenu)) {
      result.push({ ...nextItem, enabled: false, submenu: nextItem.submenu });
      continue;
    }
    result.push(nextItem);
  }

  while (result.length > 0 && isDivider(result[result.length - 1]!)) {
    result.pop();
  }
  return result;
}

function withSafeActions(
  items: ContextMenuItem[],
  onError: (error: unknown) => void,
): ContextMenuItem[] {
  return items.map((item) => {
    if (item.type === "divider" || item.type === "role") return item;
    return {
      ...item,
      submenu: item.submenu ? withSafeActions(item.submenu, onError) : undefined,
      onSelect: item.onSelect
        ? () => {
          try {
            const result = item.onSelect?.();
            if (result instanceof Promise) {
              void result.catch(onError);
            }
          } catch (error) {
            onError(error);
          }
        }
        : undefined,
    };
  });
}

function selectedTextTickerSymbol(text: string): string | null {
  const normalized = text.trim().toUpperCase();
  return /^[A-Z][A-Z0-9.\-]{0,9}$/.test(normalized) ? normalized : null;
}

function elementTarget(target: EventTarget | null): HTMLElement | null {
  return target instanceof HTMLElement ? target : null;
}

function selectionText(): string {
  return window.getSelection()?.toString().trim() ?? "";
}

function clearBrowserSelection(): void {
  window.getSelection()?.removeAllRanges();
}

function selectedTextMenuItems(text: string, registry: PluginRegistry | null, copyText: (text: string) => Promise<void>): ContextMenuItem[] {
  const symbol = selectedTextTickerSymbol(text);
  const ticker = symbol ? registry?.getTicker(symbol) ?? null : null;
  const items: ContextMenuItem[] = [
    { type: "role", role: "copy", label: "Copy" },
  ];
  if (ticker && symbol) {
    items.push(
      contextMenuDivider("selected-text:ticker-divider"),
      {
        id: "selected-text:open-ticker",
        label: "Open Ticker Research",
        onSelect: () => registry?.navigateTicker(symbol),
      },
      {
        id: "selected-text:copy-symbol",
        label: "Copy Symbol",
        onSelect: () => { void copyText(symbol); },
      },
    );
  }
  return items;
}

export function editableTextContextMenuItems(): ContextMenuItem[] {
  return [
    { type: "role", role: "undo" },
    { type: "role", role: "redo" },
    contextMenuDivider("edit:history"),
    { type: "role", role: "cut" },
    { type: "role", role: "copy" },
    { type: "role", role: "paste" },
    contextMenuDivider("edit:selection"),
    { type: "role", role: "selectAll" },
  ];
}

export function linkContextMenuItems({
  url,
  open,
  copy,
}: {
  url: string;
  open: (url: string) => void;
  copy: (text: string) => void;
}): ContextMenuItem[] {
  return [
    {
      id: "link:open",
      label: "Open Link",
      onSelect: () => open(url),
    },
    {
      id: "link:copy",
      label: "Copy Link",
      onSelect: () => copy(url),
    },
  ];
}

function appContextMenuItems(
  registry: Pick<PluginRegistry, "openCommandBar"> | null,
  commandBarAccelerator?: string,
): ContextMenuItem[] {
  return [
    {
      id: "app:command-bar",
      label: "Command Bar",
      accelerator: commandBarAccelerator,
      onSelect: () => registry?.openCommandBar(),
    },
    {
      id: "app:layout-actions",
      label: "Layout Actions...",
      onSelect: () => registry?.openCommandBar("LMA "),
    },
    contextMenuDivider("app:config-divider"),
    {
      id: "app:plugins",
      label: "Manage Plugins...",
      onSelect: () => registry?.openCommandBar("PL "),
    },
    {
      id: "app:theme",
      label: "Change Theme...",
      onSelect: () => registry?.openCommandBar("TH "),
    },
    {
      id: "app:updates",
      label: "Check for Updates",
      onSelect: () => registry?.openCommandBar("Check for Updates"),
    },
  ];
}

/** Add Alert (SA), the alerts plugin's command. */
export const ADD_ALERT_COMMAND_ID = "set-alert";

/**
 * Whether a menu can offer a plugin command: it is there, not hidden, and its plugin is on (a disabled
 * plugin keeps it registered).
 */
export function pluginCommandAvailable(
  registry: Pick<PluginRegistry, "commands" | "getCommandPluginId" | "getConfig">,
  commandId: string,
  disabledPlugins?: readonly string[],
): boolean {
  const command = registry.commands?.get(commandId);
  if (!command || command.hidden?.()) return false;
  const owner = registry.getCommandPluginId?.(commandId);
  return !owner || !(disabledPlugins ?? registry.getConfig().disabledPlugins).includes(owner);
}

/** A saved row's listing as Add Alert reads a typed symbol: its key with the row's venue, as the row is quoted. */
export function alertListingOfTicker(ticker: TickerRecord): string {
  return canonicalTickerKey(ticker.metadata.ticker, ticker.metadata.exchange);
}

/** A plugin command's form, as the command bar opens it, filled in with `values`, typing starting in `focus` when given. */
export function openPluginCommandForm(commandId: string, values: Record<string, string>, registry: Pick<PluginRegistry, "notify">, focus?: string): void {
  const opened = openFormModal({ kind: "plugin-command", commandId, values, ...(focus ? { focus } : {}) });
  if (!opened) registry.notify({ body: t("Open this from the main window."), type: "info" });
}

/** Add Alert's form, as SA opens it, filled in with the row's listing. */
function openAddAlertForm(ticker: TickerRecord, registry: Pick<PluginRegistry, "notify">): void {
  openPluginCommandForm(ADD_ALERT_COMMAND_ID, { symbol: alertListingOfTicker(ticker) }, registry);
}

/**
 * The row's listing as AP reads it: its key, with its venue where that key is a bare symbol saved for a listing
 * abroad, which typed alone is the US listing (AAA saved for the ASX fund is AAA:ASX, not NYSE Arca's AAA).
 */
function portfolioAddArg(ticker: TickerRecord): string {
  const symbol = ticker.metadata.ticker;
  const venue = canonicalExchange(ticker.metadata.exchange);
  return venue && savedAbroadForBareSymbol(symbol, ticker) ? canonicalTickerKey(symbol, venue) : symbol;
}

export function tickerContextMenuItems({
  ticker,
  financials,
  registry,
  openTicker,
  copyText,
}: {
  ticker: TickerRecord;
  financials: TickerFinancials | null;
  registry: PluginRegistry | null;
  openTicker?: (symbol: string) => void;
  copyText: (text: string) => Promise<void>;
}): ContextMenuItem[] {
  const symbol = ticker.metadata.ticker;
  // The menu's row opens the listing it is (AAA on ASX under its bare key), not the one typed AAA means.
  const exchange = ticker.metadata.exchange;
  const items: ContextMenuItem[] = [
    {
      id: "ticker:open",
      label: tf("Open {symbol} Ticker Research", { symbol }),
      onSelect: () => (openTicker ? openTicker(symbol) : registry?.navigateTicker(symbol, { exchange })),
    },
    {
      id: "ticker:pin-floating",
      label: tf("Open {symbol} in New Floating Ticker Research", { symbol }),
      onSelect: () => registry?.pinTicker(symbol, { floating: true, paneType: TICKER_RESEARCH_PANE_ID, forceNewPane: true, exchange }),
    },
    {
      id: "ticker:copy-symbol",
      label: "Copy Symbol",
      onSelect: () => { void copyText(symbol); },
    },
    contextMenuDivider("ticker:collection-divider"),
    {
      id: "ticker:add-watchlist",
      label: "Add to Watchlist...",
      onSelect: () => registry?.openCommandBar(`AW ${symbol}`),
    },
    {
      id: "ticker:add-portfolio",
      label: "Add to Portfolio...",
      onSelect: () => registry?.openCommandBar(`AP ${portfolioAddArg(ticker)}`),
    },
  ];

  if (registry && pluginCommandAvailable(registry, ADD_ALERT_COMMAND_ID)) {
    items.push({
      id: "ticker:add-alert",
      label: "Add Alert...",
      onSelect: () => openAddAlertForm(ticker, registry),
    });
  }
  if (ticker.metadata.watchlists.length > 0) {
    items.push({
      id: "ticker:remove-watchlist",
      label: "Remove from Watchlist...",
      onSelect: () => registry?.openCommandBar(`RW ${symbol}`),
    });
  }
  if (ticker.metadata.portfolios.length > 0) {
    items.push({
      id: "ticker:remove-portfolio",
      label: "Remove from Portfolio...",
      onSelect: () => registry?.openCommandBar(`RP ${symbol}`),
    });
  }

  const tickerActions = registry
    ? registry.getEnabledTickerActions().filter((action) => !action.filter || action.filter(ticker))
    : [];
  if (tickerActions.length > 0) {
    items.push(contextMenuDivider("ticker:actions-divider"));
    for (const action of tickerActions) {
      items.push({
        id: `ticker-action:${action.id}`,
        label: action.label,
        onSelect: () => { void action.execute(ticker, financials); },
      });
    }
  }

  return items;
}

/**
 * A context's own items, then what plugins add for it: the menu a right-click
 * shows, for a surface that lists it somewhere else too (the pane menu).
 */
/**
 * Marks where plugin items go among a context's own items, as a divider with
 * this id; the marker itself is never drawn. Without one they follow at the end.
 */
export function pluginContextMenuSlot(kind: ContextMenuContext["kind"]): ContextMenuItem {
  return contextMenuDivider(`${kind}:plugin-items`);
}

export function withPluginContextMenuItems(
  context: ContextMenuContext,
  localItems: ContextMenuItem[],
  registry: Pick<PluginRegistry, "getContextMenuItems"> | null,
): ContextMenuItem[] {
  const pluginItems = registry?.getContextMenuItems?.(context) ?? [];
  const slot = localItems.findIndex((item) => item.type === "divider" && item.id === `${context.kind}:plugin-items`);
  if (slot >= 0) {
    return compactContextMenuItems([...localItems.slice(0, slot), ...pluginItems, ...localItems.slice(slot + 1)]);
  }
  return compactContextMenuItems([
    ...localItems,
    ...(localItems.length > 0 && pluginItems.length > 0 ? [contextMenuDivider(`${context.kind}:plugin-divider`)] : []),
    ...pluginItems,
  ]);
}

function translateContextMenuItems(items: ContextMenuItem[]): ContextMenuItem[] {
  return items.map((item) => {
    if (item.type === "divider" || item.type === "role") return item;
    return {
      ...item,
      label: t(item.label),
      submenu: item.submenu ? translateContextMenuItems(item.submenu) : item.submenu,
    };
  });
}

function terminalContextMenuItems(items: ContextMenuItem[]): ContextMenuItem[] {
  return compactContextMenuItems(items.flatMap((item): ContextMenuItem[] => {
    if (item.type === "role") return [];
    if (item.type === "divider") return [item];
    const submenu = item.submenu ? terminalContextMenuItems(item.submenu) : [];
    return item.onSelect || submenu.length ? [{ ...item, submenu: submenu.length ? submenu : undefined }] : [];
  }));
}

function TerminalContextMenu({ items, select }: {
  items: ContextMenuItem[];
  select: (item: ContextMenuActionItem) => void;
}) {
  const [pages, setPages] = useState([items]);
  const current = pages.at(-1)!;
  const rows: HostMenuItem[] = current.map((item, index) => {
    if (item.type === "divider" || item.type === "role") return { id: `divider:${index}`, label: "", kind: "divider" };
    return {
      id: item.id,
      label: item.label,
      checked: item.checked,
      disabled: item.enabled === false,
      hint: item.submenu?.length ? "›" : item.accelerator ? formatShortcutForHost(item.accelerator, "terminal") : undefined,
    };
  });
  const backId = "\0back";
  if (pages.length > 1) rows.unshift({ id: backId, label: t("Back") });
  return <Menu key={pages.length} items={rows} onSelect={(id) => {
    if (id === backId) {
      setPages(pages.slice(0, -1));
      return;
    }
    const item = current.find((entry): entry is ContextMenuActionItem => entry.type !== "divider" && entry.type !== "role" && entry.id === id);
    if (!item) return;
    if (item.submenu?.length) {
      setPages([...pages, item.submenu]);
    } else {
      select(item);
    }
  }} />;
}

export function ContextMenuProvider({
  pluginRegistry,
  children,
}: {
  pluginRegistry?: PluginRegistry | null;
  children: ReactNode;
}) {
  const renderer = useRendererHost();
  const ui = useUiHost();
  const dialog = useOptionalDialog();
  const rightClickSelectionRef = useRef<RightClickSelectionGesture | null>(null);
  const registry = pluginRegistry ?? getSharedRegistry() ?? null;
  const keybindings = useKeybindings();
  const commandBarAccelerator = menuAcceleratorFor(keybindings, "command-bar");
  const nativeSupported = ui.capabilities?.nativeContextMenu === true && typeof renderer.showContextMenu === "function";
  const terminalDialog = ui.kind === "opentui" ? dialog : null;

  const handleActionError = useCallback((error: unknown) => {
    const message = errorMessage(error);
    registry?.notify({ body: message || zhOnlyText("Context menu action failed."), type: "error" });
  }, [registry]);

  const showContextMenu = useCallback<ContextMenuController["showContextMenu"]>(async (context, localItems, event) => {
    if (!nativeSupported && !terminalDialog) return false;
    const copyItems = nativeSupported ? tableCopyMenuItems(event, renderer.copyText.bind(renderer)) : [];
    const contributed = withPluginContextMenuItems(context, withTableCopyItems(localItems, copyItems), registry);
    const items = nativeSupported ? contributed : terminalContextMenuItems(contributed);
    if (!hasRunnableContextMenuItem(items)) return false;

    event?.preventDefault?.();
    event?.stopPropagation?.();
    const menuItems = withSafeActions(translateContextMenuItems(items), handleActionError);
    if (nativeSupported && renderer.showContextMenu) return renderer.showContextMenu(menuItems);
    if (!terminalDialog) return false;
    const width = Math.min(60, Math.max(24, ...menuItems.map((item) => item.type === "divider" ? 0 :
      displayWidth(item.label ?? "") + displayWidth(item.accelerator ?? "") + (item.checked === undefined ? 0 : 4) + 6)));
    const scope = menuItems.find((item): item is ContextMenuActionItem => item.type !== "role" && item.type !== "divider" && !!item.remoteScope)?.remoteScope;
    void terminalDialog.prompt<ContextMenuActionItem>({
      anchor: dialogAnchorOf(event) ?? undefined,
      closeOnClickOutside: true,
      style: { width, paddingX: 1, paddingY: 0 },
      content: ({ resolve }) => {
        const menu = <TerminalContextMenu items={menuItems} select={resolve} />;
        return scope ? <RemoteUiScope scope={scope}>{menu}</RemoteUiScope> : menu;
      },
    }).then((selected) => selected?.onSelect?.()).catch(handleActionError);
    return true;
  }, [handleActionError, nativeSupported, registry, renderer, terminalDialog]);

  useEffect(() => {
    if (!nativeSupported || typeof document === "undefined") return;
    const handleDocumentRightClickStart = (event: MouseEvent | PointerEvent) => {
      if (event.button !== 2) return;
      const target = elementTarget(event.target);
      if (target?.closest(EDITABLE_SELECTOR)) {
        rightClickSelectionRef.current = null;
        return;
      }

      const now = Date.now();
      if (!rightClickSelectionRef.current || now - rightClickSelectionRef.current.startedAt > 500) {
        rightClickSelectionRef.current = {
          selectedBefore: selectionText(),
          startedAt: now,
        };
      }
      event.preventDefault();
    };
    const handleDocumentSelectStart = (event: Event) => {
      if (!rightClickSelectionRef.current) return;
      const target = elementTarget(event.target);
      if (target?.closest(EDITABLE_SELECTOR)) return;
      event.preventDefault();
    };
    const handleDocumentContextMenu = (event: MouseEvent) => {
      const target = elementTarget(event.target);
      if (target?.closest(EDITABLE_SELECTOR)) return;
      const gesture = rightClickSelectionRef.current;
      let selected = selectionText();
      const browserCreatedSelection = !!gesture && !gesture.selectedBefore && !!selected;
      if (browserCreatedSelection) {
        clearBrowserSelection();
        selected = "";
      }
      globalThis.setTimeout(() => {
        if (rightClickSelectionRef.current === gesture) {
          rightClickSelectionRef.current = null;
        }
      }, 0);
      if (target?.closest(MENU_SURFACE_SELECTOR)) return;
      if (!selected) {
        void showContextMenu(
          { kind: "app" },
          appContextMenuItems(registry, commandBarAccelerator),
          event,
        );
        return;
      }
      void showContextMenu(
        { kind: "selected-text", text: selected },
        selectedTextMenuItems(selected, registry, renderer.copyText.bind(renderer)),
        event,
      );
    };
    document.addEventListener("pointerdown", handleDocumentRightClickStart, true);
    document.addEventListener("mousedown", handleDocumentRightClickStart, true);
    document.addEventListener("selectstart", handleDocumentSelectStart, true);
    document.addEventListener("contextmenu", handleDocumentContextMenu, true);
    return () => {
      document.removeEventListener("pointerdown", handleDocumentRightClickStart, true);
      document.removeEventListener("mousedown", handleDocumentRightClickStart, true);
      document.removeEventListener("selectstart", handleDocumentSelectStart, true);
      document.removeEventListener("contextmenu", handleDocumentContextMenu, true);
    };
  }, [commandBarAccelerator, nativeSupported, registry, renderer, showContextMenu]);

  const value = useMemo(() => ({ showContextMenu }), [showContextMenu]);
  return (
    <ContextMenuControllerContext value={value}>
      {children}
    </ContextMenuControllerContext>
  );
}

export function useContextMenu(): ContextMenuController {
  const context = useContext(ContextMenuControllerContext);
  if (!context) {
    return noopContextMenuController;
  }
  return context;
}

export function useTickerContextMenu({
  ticker,
  financials,
  onOpen,
}: {
  ticker: TickerRecord | null | undefined;
  financials?: TickerFinancials | null;
  onOpen?: (symbol: string) => void;
}) {
  const { showContextMenu } = useContextMenu();
  const renderer = useRendererHost();
  const registry = getSharedRegistry() ?? null;
  return useCallback((event?: ContextMenuEventLike) => {
    if (!ticker) return Promise.resolve(false);
    return showContextMenu(
      {
        kind: "ticker",
        symbol: ticker.metadata.ticker,
        ticker,
        financials: financials ?? null,
      },
      tickerContextMenuItems({
        ticker,
        financials: financials ?? null,
        registry,
        openTicker: onOpen,
        copyText: renderer.copyText.bind(renderer),
      }),
      event,
    );
  }, [financials, onOpen, registry, renderer, showContextMenu, ticker]);
}
