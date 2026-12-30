import { translatedHintLabel } from "../../../../components/ui/key-hint-words";
import { useCallback, useEffect, useMemo, useState } from "react";
import { formatActionChords, formatAdvertisedChord, hasKeybindingCaptureRequest, subscribeKeybindingCapture, useKeybindings } from "../../../../app/keybindings";
import { Notice, usePaneFooter, usePaneMenuItems, usePaneTabs, type PaneHint, type TableSection } from "../../../../components";
import { useAppLanguage } from "../../../../i18n/react";
import { t, tf } from "../../../../i18n";
import { colors } from "../../../../theme/colors";
import type { PaneProps } from "../../../../types/plugin";
import { Box, ScrollBox, Text, useRendererHost, useShortcutLabel, useUiCapabilities, useUiHost } from "../../../../ui";
import { detectShortcutPlatform, getShortcutDisplayMode } from "../../../../utils/shortcut-labels";
import { getSharedRegistry } from "../../../registry";
import { apiClient, type CloudPricing } from "../../../../api-client";
import { trialDaysOf } from "../../../../account/billing";
import { usePluginAppActions, usePluginPaneState } from "../../../runtime";
import type { PluginModule } from "../../plugin-module";
import { requestFeedbackDialog } from "../../../../components/feedback-dialog";
import { DOCS_PANE_TEMPLATE_ID } from "../../../../docs/content";
import { FeedbackTab } from "./feedback-tab";
import { FunctionsTable } from "./functions-table";
import { KeybindingsEditor } from "./keybindings-editor";
import { ShortcutTable, type ShortcutTableEntry } from "./shortcut-table";
import { resolveCommandShortcuts, resolveWindowTemplates } from "./shortcut-model";
import { badgeColumnWidth, helpBadge, helpText } from "./table-cells";
import { logFailure } from "../../../../utils/log-failure";
import { VERSION } from "../../../../version";
import { getCurrentPluginTarget } from "../../../current-target";
import { openUrl } from "../../../../components/ui/external-link";
import { useShortcut } from "../../../../react/input";
import { isPlainKey } from "../../../../utils/keyboard";

const HELP_TABS = [
  { label: "Basics", value: "basics" },
  { label: "Functions", value: "functions" },
  { label: "Shortcuts", value: "shortcuts" },
  { label: "Reference", value: "reference" },
  // The value stays "issues" so panes saved on this tab still open on it.
  { label: "Feedback", value: "issues" },
] as const;

type HelpTabId = typeof HELP_TABS[number]["value"];
const GLOOMBERB_ISSUES_URL = "https://github.com/gloom-sh/gloomberb/issues";
/** Where the web app sends people who want the installed app. */
const DESKTOP_DOWNLOAD_URL = "https://gloom.sh/download/desktop";
const DESKTOP_DOWNLOAD_DESCRIPTION = "Get Gloom for Mac or Windows";

function entry(id: string, badges: string[], description: string): ShortcutTableEntry {
  return { id, badges, description };
}

/** A key with a modifier, or the backtick: either one closes the bar it opened, where a plain letter would be typed. */
function closesCommandBar(label: string): boolean {
  return label === "`" || label.includes("+") || /[⌃⌥⇧⌘]/.test(label);
}

/** Real functions on real tickers, one click each, for someone who has not learned a code yet. */
const TRY_THESE = [
  { query: "DES AAPL", description: "Apple at a glance" },
  { query: "GP NVDA", description: "Nvidia's price chart" },
  { query: "FA MSFT", description: "Microsoft's financials" },
  { query: "CMP AAPL MSFT", description: "Apple and Microsoft side by side" },
  { query: "EE TSLA", description: "What analysts expect from Tesla" },
] as const;

/** A description up to its first stop or comma, in any of the app's languages: a menu line short enough to keep its code. */
function firstClause(text: string): string {
  return text.split(/[.,。，、]/u)[0]!.trim() || text;
}

/** The most of a table its key column takes, however many chips a row carries. */
const KEY_COLUMN_MAX_SHARE = 0.4;
/** The widest the key column grows for a row's chips side by side; past it the terminal sets them on the lines under it. */
const KEY_COLUMN_MAX = 24;

function HelpPane({ focused, width, height }: PaneProps) {
  const registry = getSharedRegistry();
  const { openCommandBar, showPane, hidePane, createPaneFromTemplate } = usePluginAppActions();
  // Esc closes Help, once nothing in it took the key: a search, a key
  // capture or a form backs out first.
  useShortcut((event) => {
    if (!isPlainKey(event, "escape", "esc")) return;
    event.preventDefault();
    event.stopPropagation();
    hidePane("help");
  }, { phase: "idle", enabled: focused });
  // A key capture requested from the command bar belongs to the Shortcuts
  // tab, whether the pane is already open or is being opened for it.
  const [activeTabId, setActiveTabId] = usePluginPaneState<HelpTabId>("activeTab", "basics");
  useEffect(() => {
    if (hasKeybindingCaptureRequest()) setActiveTabId("shortcuts");
  }, []);
  const commandShortcuts = resolveCommandShortcuts(registry);
  const windowTemplates = resolveWindowTemplates(registry);
  // The codes this app has: the web, a plugin switched off or one never
  // installed leaves some out, and Basics only points at codes that run. A
  // string, so the rows built from it keep their identity between renders.
  const knownCodesKey = registry
    ? [...new Set([...commandShortcuts, ...windowTemplates].map((shortcut) => shortcut.badges[0] ?? ""))].sort().join(" ")
    : null;
  const uiHost = useUiHost();
  const shortcutPlatform = detectShortcutPlatform();
  const shortcutDisplayMode = getShortcutDisplayMode(uiHost.kind);
  // Every key a row names reads as this host writes keys: ⇧↩ and ⌃P/N on a Mac.
  const keyLabel = useShortcutLabel();
  const keybindings = useKeybindings();
  const actionBadges = (actionId: string) => formatActionChords(keybindings, actionId, shortcutDisplayMode, shortcutPlatform);
  // A pair names its first keys, ( and ), as the pane hints do; the Shortcuts tab lists every key bound.
  const pairBadges = (kind: "view" | "subview" | "item") => [
    ...actionBadges(`navigate-prev-${kind}`).slice(0, 1),
    ...actionBadges(`navigate-next-${kind}`).slice(0, 1),
  ];
  const itemBadges = pairBadges("item");
  const commandBarBadges = actionBadges("command-bar");
  // The one key the top bar shows beside its search.
  const commandBarKey = formatAdvertisedChord(keybindings, "command-bar", shortcutDisplayMode);
  const tickerSearchBadges = actionBadges("ticker-search");
  const windowMoveBadges = actionBadges("window-move-mode");
  const windowResizeBadges = actionBadges("window-resize-mode");
  const functionHelpBadges = actionBadges("function-help");
  const askBadges = actionBadges("pane-ask");
  useEffect(() => subscribeKeybindingCapture(() => setActiveTabId("shortcuts")), []);
  const copyBadges = shortcutDisplayMode === "terminal" ? ["Ctrl+Shift+C"] : [keyLabel("CmdOrCtrl+C")];
  const pasteBadges = shortcutDisplayMode === "terminal" ? ["Ctrl+Shift+V"] : [keyLabel("CmdOrCtrl+V")];
  const [functionsSearching, setFunctionsSearching] = useState(false);
  // The UPGRADE line says how long the trial is; the length comes from /pricing.
  const [pricing, setPricing] = useState<CloudPricing | null>(null);
  useEffect(() => {
    if (activeTabId !== "reference" || pricing) return;
    let live = true;
    void apiClient.getCloudPricing()
      .then((next) => {
        if (live) setPricing(next);
      })
      .catch(logFailure("help", "Load Cloud pricing for help failed"));
    return () => {
      live = false;
    };
  }, [activeTabId, pricing]);
  const trialDays = trialDaysOf(pricing);
  // The Functions search only owns the keyboard while its tab is showing.
  const selectTab = (value: string) => {
    setFunctionsSearching(false);
    setActiveTabId(value as HelpTabId);
  };
  const { strip: tabStrip, rows: tabRows } = usePaneTabs({
    tabs: HELP_TABS.map((tab) => ({ ...tab, label: helpText(tab.label) })), activeValue: activeTabId, onSelect: selectTab, focused, compact: true,
  });
  const contentHeight = Math.max(0, height - tabRows);
  // The scrolling tab bodies pad by one cell, so their tables get the rest.
  const bodyWidth = Math.max(1, width - 2);
  const rendererHost = useRendererHost();

  const openDebugLog = useCallback(() => {
    showPane("debug");
  }, [showPane]);

  const openLayoutActions = useCallback(() => {
    openCommandBar("LMA ");
  }, [openCommandBar]);

  const openPluginManager = useCallback(() => {
    openCommandBar("PL ");
  }, [openCommandBar]);

  const openDocs = useCallback(() => {
    createPaneFromTemplate(DOCS_PANE_TEMPLATE_ID);
  }, [createPaneFromTemplate]);

  const openIssues = useCallback(() => {
    void rendererHost.openExternal(GLOOMBERB_ISSUES_URL);
  }, [rendererHost]);

  const openChangelog = useCallback(() => {
    createPaneFromTemplate("changelog-pane", { values: { version: VERSION } });
  }, [createPaneFromTemplate]);

  const openDesktopDownload = useCallback(() => {
    void rendererHost.openExternal(DESKTOP_DOWNLOAD_URL);
  }, [rendererHost]);

  // Each tab's actions. `l` moves between tabs, so layout actions take `a`.
  const language = useAppLanguage();
  const tabHints = useMemo<PaneHint[]>(() => {
    if (activeTabId === "basics") {
      return [{ id: "docs", key: "d", label: translatedHintLabel("Docs", "ocs"), title: t("Open Docs"), onPress: openDocs }];
    }
    // The layout rows are here, so their action is.
    if (activeTabId === "reference") {
      return [{ id: "layout-actions", key: "a", label: translatedHintLabel("Layout Actions", " layout actions"), title: t("Layout Actions"), onPress: openLayoutActions }];
    }
    if (activeTabId === "functions") {
      return [{ id: "plugins", key: "p", label: translatedHintLabel("Plugins", "lugins"), title: t("Manage Plugins"), onPress: openPluginManager }];
    }
    if (activeTabId === "issues") {
      return [
        { id: "send-feedback", key: "s", label: translatedHintLabel("Send Feedback", "end feedback"), title: t("Send Feedback"), onPress: () => { requestFeedbackDialog(); } },
        { id: "debug-log", key: "d", label: translatedHintLabel("Debug Log", "ebug log"), title: t("Open Debug Log"), onPress: openDebugLog },
        { id: "issues", key: "o", label: translatedHintLabel("GitHub Issues", "pen GitHub issues"), title: t("Open GitHub Issues"), onPress: openIssues },
      ];
    }
    return [];
  }, [activeTabId, language, openDebugLog, openDocs, openIssues, openLayoutActions, openPluginManager]);

  // The footer binds each hint's key; a search field keeps its typing.
  usePaneFooter("help:tab", () => tabHints.length > 0 ? { hints: tabHints } : null, [tabHints]);

  const runQuery = useCallback((query: string) => {
    registry?.runCommandBarQuery(query);
  }, [registry]);
  const hasCode = useMemo(() => {
    const known = knownCodesKey === null ? null : new Set(knownCodesKey.split(" "));
    return (code: string) => !known || known.has(code);
  }, [knownCodesKey]);
  const tryRows = useMemo(() => TRY_THESE.filter((row) => hasCode(row.query.split(" ")[0]!)), [hasCode]);
  const trySections = useMemo<Array<TableSection<ShortcutTableEntry>>>(() => tryRows.length > 0 ? [{
    label: "Try These",
    items: tryRows.map((row) => ({
      ...entry(`try:${row.query}`, row.query.split(" "), row.description),
      run: () => runQuery(row.query),
    })),
  }] : [], [runQuery, tryRows]);
  // The keyboard reaches the same rows from the pane menu.
  usePaneMenuItems("help:try-these", () => activeTabId === "basics"
    ? tryRows.map((row) => ({
      id: `try:${row.query}`,
      label: `${t(row.description)} (${row.query})`,
      onSelect: () => runQuery(row.query),
    }))
    : null, [activeTabId, language, runQuery, tryRows]);

  // What to do first, by task rather than by key: new people leave when they
  // do not know any code or what the data is for. DES leads Try These and the
  // command bar list below, so it is not repeated here. One click each, as
  // Try These is: a row that names a code and does nothing when pressed reads
  // as broken to someone who has not typed one yet.
  const startRows = useMemo(() => [
    entry("start-ap", ["AP"], "Add what you own. Alerts and emails then follow your portfolio."),
    entry("start-pf", ["PF"], "Your portfolio and watchlists."),
    entry("start-most", ["MOST"], "Today's biggest movers, with pre-market, after-hours and gap lists."),
    entry("start-top", ["TOP"], "The top market stories, ranked."),
    entry("start-ern", ["ERN"], "Upcoming earnings, with the move options imply."),
    entry("start-eco", ["ECO"], "The economic calendar."),
    entry("start-askg", ["ASKG", helpBadge("<question>")], "Ask Gloom: answers that cite filings, calls and news."),
  ].filter((item) => hasCode(item.badges[0]!)).map((item) => {
    const code = item.badges[0]!;
    // A code that takes words opens the bar with the code typed, ready for them.
    return { ...item, run: item.badges.length > 1 ? () => openCommandBar(`${code} `) : () => runQuery(code) };
  }), [hasCode, language, openCommandBar, runQuery]);
  const startSections = useMemo<Array<TableSection<ShortcutTableEntry>>>(
    () => startRows.length > 0 ? [{ label: "Start Here", items: startRows }] : [],
    [startRows],
  );
  usePaneMenuItems("help:start-here", () => activeTabId === "basics"
    ? startRows.map((row) => ({
      id: row.id,
      label: `${firstClause(t(row.description))} (${row.badges[0]})`,
      onSelect: row.run,
    }))
    : null, [activeTabId, language, startRows]);

  // The app's version and, in the browser, the installed app: kept out of the
  // status bar, which holds only what a new visitor needs.
  const aboutRows = useMemo(() => [
    ...(hasCode("CHG")
      ? [{ ...entry("about-changelog", ["CHG"], tf("What's new in v{version}", { version: VERSION })), run: openChangelog }]
      : []),
    ...(getCurrentPluginTarget() === "web"
      ? [{ ...entry("about-desktop", [], t(DESKTOP_DOWNLOAD_DESCRIPTION)), run: openDesktopDownload }]
      : []),
  ], [hasCode, language, openChangelog, openDesktopDownload]);
  const aboutSections = useMemo<Array<TableSection<ShortcutTableEntry>>>(
    () => aboutRows.length > 0 ? [{ label: "About", items: aboutRows }] : [],
    [aboutRows],
  );
  // The keyboard reaches them from the pane menu, as it does Try These.
  usePaneMenuItems("help:about", () => activeTabId === "basics"
    ? aboutRows.map((row) => ({
      id: row.id,
      label: row.id === "about-desktop" ? t("Download desktop app") : `${row.description} (CHG)`,
      onSelect: row.run,
    }))
    : null, [activeTabId, aboutRows]);

  const keyEntry = (id: string, badges: string[], description: string) => entry(id, badges.map(keyLabel).map(helpBadge), description);
  const referenceSections = useMemo<Array<TableSection<ShortcutTableEntry>>>(() => [
    {
      label: "Command Bar",
      items: [
        ...(commandBarBadges.length > 0
          ? [entry("cmd-open", commandBarBadges, "Open command mode for actions, pane commands, and typed prefixes.")]
          : []),
        ...(tickerSearchBadges.length > 0
          ? [entry("cmd-ticker-search", tickerSearchBadges, tf("Ticker search: {enter} changes the focused pane's ticker and the panes linked to it, as a click on the ticker in a pane's title does on the desktop and the web. {key} opens a new pane. From a pane with no ticker it opens DES.", { enter: keyLabel("Enter"), key: keyLabel("Shift+Enter") }))]
          : []),
        entry("cmd-des", ["DES", helpBadge("<ticker>")], "Open security details for a specific ticker."),
        entry("cmd-help-card", ["HELP", helpBadge("<function>")], "Open a function's help card: what it shows, its keys, how fresh its data is. HELP HELP reaches support."),
        entry("cmd-docs", ["DOCS", helpBadge("<function>")], "Read the docs and Academy lessons in the app. The ? on a pane opens its entry."),
        entry("cmd-upgrade", ["UPGRADE"], tf("Real-time data on Plus or Pro, free for {days} days.", { days: trialDays })),
        entry("cmd-mcp", ["MCP"], "Connect Claude Code, Codex, Cursor or any MCP client to Gloom's research tools."),
        keyEntry("cmd-move", ["Up/Down", "Ctrl+P/N"], "Move through command bar results."),
        keyEntry("cmd-page", ["PageUp/PageDown", "Ctrl+Home/End"], "Jump a page, or to the first or last result."),
        keyEntry("cmd-run", ["Enter", "Shift+Enter"], "Run the selected result or its secondary action."),
        keyEntry("cmd-accept-arg", ["Tab"], "Accept a suggested command argument when one is available."),
        entry("cmd-close", [keyLabel("Esc"), ...tickerSearchBadges.filter(closesCommandBar)], "Close the command bar."),
        keyEntry("cmd-clear", ["Ctrl+U"], "Delete the command text before the caret."),
        keyEntry("cmd-delete-word", ["Ctrl+W"], "Delete the previous word in command text."),
        keyEntry("cmd-back", ["Backspace"], "Go back from a nested command screen when the query is empty."),
      ],
    },
    {
      label: "Navigation",
      items: [
        entry("rows", [...actionBadges("navigate-up"), ...actionBadges("navigate-down")], "Move through focused table and list rows."),
        entry("move-row", [...actionBadges("move-row-up"), ...actionBadges("move-row-down")], "Move a watchlist row up or down, as dragging it does. The list keeps your order."),
        keyEntry("activate", ["Enter"], "Open or activate the selected row."),
        entry("tabs", [...actionBadges("navigate-left"), ...actionBadges("navigate-right")], "Switch tabs when a tab bar is focused."),
        entry("views", pairBadges("view"), "Switch the focused pane's nested view."),
        entry("subviews", pairBadges("subview"), "Cycle a third-level view, such as the maturity filter in Treasury Auctions."),
        entry("pane-items", itemBadges, "Step through pane items such as expiries, sort columns, notes, or channels. The pane menu names the action."),
        keyEntry("back", ["Esc", "Backspace"], "Go back from a detail view."),
        entry("pane-menu", actionBadges("pane-menu"), "Open the focused pane's menu: every action in the pane with its key, sorting, filters, tabs, toggles and the pane actions."),
        ...(functionHelpBadges.length > 0
          ? [entry("function-help", functionHelpBadges, "Open the focused pane's help card; Enter reads its docs.")]
          : []),
        ...(askBadges.length > 0
          ? [entry("ask-gloom", askBadges, "Ask Gloom about the focused pane, in a new conversation with the pane attached. Also Ask Gloom in the pane menu.")]
          : []),
        keyEntry("search", ["/"], "Search in the focused pane."),
        keyEntry("sidebar", ["<", ">"], "Narrow or widen the list beside the content, as in MAP and ASKG."),
        keyEntry("warnings", ["!"], "Open the focused pane's data warnings."),
        entry("notification", actionBadges("notification-action"), "Run the newest notification."),
        entry("notification-dismiss", actionBadges("notification-dismiss"), "Dismiss the newest notification."),
      ],
    },
    {
      label: "Forms",
      items: [
        keyEntry("toggle", ["Space"], "Toggle a checkbox or a multi-select choice."),
        entry("reorder", itemBadges, "Reorder ordered multi-select choices."),
        keyEntry("submit", [shortcutDisplayMode === "terminal" ? "Ctrl+S" : "CmdOrCtrl+S"], "Submit a form from any field."),
      ],
    },
    {
      label: "Scrolling",
      items: [
        keyEntry("page", ["PageUp/PageDown"], "Move a table or list a page at a time, or scroll the focused pane."),
        keyEntry("ends", ["Home/End"], "Jump to the first or last row, or the start or end of the pane."),
        keyEntry("columns", ["Shift+Left/Right"], "Scroll a wide table's columns."),
      ],
    },
    {
      label: "Charts",
      items: [
        keyEntry("pan", ["Drag", "Scroll"], "Pan the chart through time."),
        keyEntry("pan-keys", ["a/d", "Shift+Left/Right"], "Pan the focused chart through time."),
        keyEntry("cursor", ["Left/Right", "Esc"], "Step the focused chart's cursor through its dates, or clear it."),
        entry("legend", [...itemBadges, keyLabel("Space")], "Pick a legend series and show or hide it."),
        keyEntry("zoom-tool", ["Shift+Z", "Shift+Drag"], "Pick the zoom tool, then drag a time range."),
        keyEntry("ruler", ["Shift+M", "Alt+Drag"], "Pick the ruler, then drag to measure a move."),
        keyEntry("draw", ["Shift+D", "Shift+P"], "Draw a trend line or a freehand shape."),
        keyEntry("shapes", ["Shift+J", "Shift+B", "Shift+F"], "Draw a horizontal ray, a rectangle or a Fib retracement."),
        keyEntry("place", ["Enter", "Arrows"], "With a tool picked, Enter starts it at the cursor, the arrows move its end, and Enter finishes it."),
        entry("drawings", itemBadges, "With a drawing tool picked, pick a drawing or level."),
        keyEntry("colour", ["c", "Backspace"], "Cycle the drawing colour, or delete the picked drawing (the last one while a drawing tool is picked)."),
        keyEntry("zoom-pointer", shortcutDisplayMode === "terminal" ? ["Ctrl+Scroll"] : ["Ctrl+Scroll", "Pinch"], "Zoom time around the pointer."),
        keyEntry("time-axis", ["Drag"], "On the time axis, zoom time: left zooms in, right zooms out. Double-click fits it again."),
        keyEntry("value-axis", ["Drag", "Scroll"], "On a value axis, stretch or squeeze that panel's values. Dragging the plot then moves them too."),
        keyEntry("value-fit", ["Double-click", "Auto"], "Fit a hand-scaled panel's values again, from its axis or the Auto button at its foot."),
        keyEntry("zoom-keys", ["+/-", "0"], "Zoom the focused chart in or out, or reset it, values included."),
        entry("chart-range", pairBadges("subview"),
          "Step the focused chart to a shorter or longer range, from the newest hour of its session (1H) or four (4H) to ALL. 1-8 pick 1D to ALL."),
        entry("chart-countdown", commandBarBadges, "Search for Candle Countdown in Chart Settings to show the time left in the current intraday bar."),
        entry("chart-bars", pairBadges("view"),
          "Step the focused chart to finer or coarser bars, such as 1-minute to 5-minute. b lists every bar size."),
        shortcutDisplayMode === "terminal"
          ? keyEntry("panel-height", ["Shift+Up/Down"], "Make the top panel taller or shorter; Reset Panel Heights in the pane menu puts back the split.")
          : keyEntry("panel-height", ["Drag", "Shift+Up/Down"], tf("Drag the line between two panels to resize them, double-click it for the default split; {taller} and {shorter} resize the top panel.", { taller: keyLabel("Shift+Up"), shorter: keyLabel("Shift+Down") })),
        keyEntry("panel-max", ["Double-click"], "Double-click a panel to give it the whole chart, and again to show every panel."),
        keyEntry("tools-hide", ["Shift+T"], "Keep the drawing tools open, or let them fold again to a single button showing the tool in hand that opens under the pointer."),
        keyEntry("legend-fold", ["Shift+L"], "Fold the legend to its first series and a count of the rest, or open it again."),
      ],
    },
    {
      label: "Map",
      items: [
        keyEntry("map-pan", ["m", "Arrows"], "Give the arrow keys to the map and pan it; Shift pans further, Esc gives them back to the list."),
        keyEntry("map-zoom", ["+/-", "0"], "Zoom the map in or out, or reset it."),
        keyEntry("map-pointer", ["Scroll", "Pinch"], "Zoom the map around the pointer; drag to pan, double-click to zoom in."),
      ],
    },
    {
      label: "Clipboard",
      items: [
        entry("copy", copyBadges, "Copy the active terminal selection."),
        entry("paste", pasteBadges, "Paste clipboard text into the active input."),
      ],
    },
    {
      label: "Panes",
      items: [
        keyEntry("cancel-drag", ["Esc"], "Cancel an active pane drag."),
        keyEntry("close-pane", ["Esc", "Esc"], "Close the focused pane when nothing is being dragged."),
      ],
    },
    {
      // Panes in the layout keep the saved layout and floating ones follow the pointer; the keyboard's way is Window Mode below.
      label: "Layout",
      items: [
        keyEntry("layout-drag", ["Drag"], "Floating panes can be dragged by the title bar and resized from the lower-right corner."),
        { ...entry("layout-actions", ["LMA"], "Use Layout Actions for split, move, duplicate, close all floating panes, undo, redo, and layout presets."), run: openLayoutActions },
      ],
    },
    {
      label: "Window Mode",
      items: [
        ...(windowMoveBadges.length > 0
          ? [entry("enter-move", windowMoveBadges, "Enter window mode to move the focused window.")]
          : []),
        ...(windowResizeBadges.length > 0
          ? [entry("enter-resize", windowResizeBadges, "Enter window mode to resize the focused window.")]
          : []),
        keyEntry("mode", ["m", "r"], "Switch between move and resize."),
        keyEntry("float", ["d"], "Float the selected window, or return it to the layout."),
        entry("move", ["left", "down", "up", "right"].flatMap((direction) => actionBadges(`navigate-${direction}`)), "Move, resize, or choose where it goes in the layout."),
        keyEntry("step", ["Shift"], "Use larger move and resize steps with direction keys."),
        keyEntry("cycle", ["Tab", "w"], "Cycle windows or resize handles."),
        keyEntry("commit", ["Enter", "Esc"], "Commit pending changes or exit window mode."),
      ],
    },
  ], [language, askBadges, commandBarBadges, copyBadges, functionHelpBadges, keyLabel, openLayoutActions, pasteBadges, tickerSearchBadges, trialDays, windowMoveBadges, windowResizeBadges, keybindings]);

  // A tab's key column is as wide as its own longest group of chips: Basics names codes (CMP AAPL MSFT), Reference
  // names chords twice as long, and a column sized for those left Basics half empty with its descriptions cut.
  // A narrow pane caps it, and a row past the cap sets its chips on the lines under it.
  const terminal = useUiCapabilities().nativePaneChrome !== true;
  const keyColumnMax = Math.max(8, Math.min(terminal ? KEY_COLUMN_MAX : Infinity, Math.floor(width * KEY_COLUMN_MAX_SHARE)));
  const basicsSections = useMemo(
    () => [...trySections, ...startSections, ...aboutSections],
    [aboutSections, startSections, trySections],
  );
  const basicsKeyWidth = useMemo(() => badgeColumnWidth(
    basicsSections.flatMap((section) => section.items.map((item) => item.badges)),
    { min: 8, max: keyColumnMax },
  ), [basicsSections, keyColumnMax]);
  const referenceKeyWidth = useMemo(() => badgeColumnWidth(
    referenceSections.flatMap((section) => section.items.map((item) => item.badges)),
    { min: 8, max: keyColumnMax },
  ), [keyColumnMax, referenceSections]);

  const renderContent = () => {
    switch (activeTabId) {
      case "reference":
      case "functions":
      case "shortcuts":
        // Rendered outside the scroll box; these tabs are their own table.
        return null;

      case "issues":
        return <FeedbackTab width={bodyWidth} />;

      case "basics":
      default:
        return (
          <>
            {/* One line on how any of it is reached, then one table: every row opens what it names. */}
            <Box marginBottom={1}>
              <Text fg={colors.textDim} wrapText>
                {commandBarKey
                  ? tf("Click a row to open it, or press {key} and type what you want, like \"top news\".", { key: commandBarKey })
                  : t("Click a row to open it, or click the search bar and type what you want, like \"top news\".")}
              </Text>
            </Box>
            <ShortcutTable sections={basicsSections} width={bodyWidth} keyWidth={basicsKeyWidth} keyLabel="TYPE" descriptionLabel="OPENS" />
          </>
        );
    }
  };

  return (
    <Box flexDirection="column" width={width} height={height}>
      {tabStrip && <Box width={width} height={1} flexShrink={0}>{tabStrip}</Box>}
      {activeTabId === "shortcuts" ? (
        <KeybindingsEditor focused={focused} width={width} height={contentHeight} />
      ) : activeTabId === "functions" ? (
        <FunctionsTable
          commandShortcuts={commandShortcuts}
          windowTemplates={windowTemplates}
          focused={focused}
          width={width}
          height={contentHeight}
          searching={functionsSearching}
          onSearchingChange={setFunctionsSearching}
          onRunPrefix={openCommandBar}
        />
      ) : activeTabId === "reference" ? (
        <ShortcutTable
          sections={referenceSections}
          width={width}
          keyWidth={referenceKeyWidth}
          height={contentHeight}
          after={(
            <Box paddingX={1} flexShrink={0}>
              <Notice tone="muted">
                {t("The chart tool icons sit over its top-left corner. Most terminals keep shift-drag and option-drag for their own text selection, so pick the tool there instead.")}
              </Notice>
            </Box>
          )}
        />
      ) : (
        <ScrollBox key={activeTabId} width={width} height={contentHeight} scrollY>
          <Box flexDirection="column" paddingX={1}>
            {renderContent()}
          </Box>
        </ScrollBox>
      )}
    </Box>
  );
}

export const helpModule: PluginModule = {
  setup(ctx) {
    // The browser's way to the installed app; the desktop app and the terminal are installed already.
    ctx.registerCommand({
      id: "download-desktop-app",
      label: "Download Desktop App",
      description: DESKTOP_DOWNLOAD_DESCRIPTION,
      keywords: ["desktop", "download", "install", "app", "mac", "macos", "windows"],
      category: "config",
      hidden: () => getCurrentPluginTarget() !== "web",
      execute: () => {
        openUrl(DESKTOP_DOWNLOAD_URL);
      },
    });
  },
  panes: [
    {
      id: "help",
      name: "Help",
      icon: "?",
      component: HelpPane,
      reportFreshness: { status: "not-a-feed", basis: "documentation", local: true },
      defaultPosition: "right",
      defaultMode: "floating",
      defaultFloatingSize: { width: 88, height: 32 },
    },
  ],
};
