import { getLanguage, t, tf } from "../../../../i18n";
import { zhOnlyTemplate, zhOnlyText } from "../../../../i18n/scoped-display";
import type { AppState } from "../../../../state/app/context";
import type {
  CommandDef,
  PaneTemplateCreateOptions,
  PaneTemplateDef,
} from "../../../../types/plugin";
import type { TickerRecord } from "../../../../types/ticker";
import { functionQueryTerms } from "../../../../utils/function-search";
import { fuzzyFilter } from "../../../../utils/fuzzy-search";
import {
  buildAssistResultItems,
  isQuestionLike,
  shouldShowAssistRow,
  type AssistRowHandlers,
} from "../../assist/model";
import { matchPrefix, type Command } from "../../commands/registry";
import { pastedRootList, type PastedRootList } from "../../commands/collection-list";
import { isCollectionCommand, SECURITY_DESCRIPTION_SEARCH } from "../../helpers";

/** A command's code that is a ticker's shape too: letters, as a US listing's symbol is written. */
const TICKER_SHAPED_CODE = /^[A-Z]{1,5}$/;
import { recentPaneTemplateArg } from "../../pane-templates/items";
import { dedupeById, PASTED_LIST_CATEGORY } from "../../view-model";
import { isDefaultSelectable, type ResultItem } from "../../list/model";
import { companyLabel, shortcutLookupText } from "./ticker-first";
import { commandShortcutQuery, shortcutActionLabel, shortcutArgument, type parseRootShortcutIntent } from "./shortcuts";
import type { CommandBarRoute } from "../../workflow/types";
import { createRootCommandItemBuilder } from "./command-items";
import { buildRootShortcutItem, lookupInstrument, overviewResult, type OpenDescription } from "./shortcut-items";
import { buildHelpArgumentItems, shortcutHelpRow } from "./help-items";
import { buildStartHereItems } from "./start-here";
import { functionPhraseRow, pricePhraseRows, type FunctionPhraseOptions } from "./function-phrases";
import { showsCommandBarIntro } from "../../../../app/command-bar-intro";
import { parseExplicitVenueQuery } from "../../../../tickers/search";

type RootShortcutIntent = ReturnType<typeof parseRootShortcutIntent>;

interface PaneTemplateItemOptions {
  category?: string;
  createOptions?: PaneTemplateCreateOptions;
  showShortcut?: boolean;
  shortcutExecution?: boolean;
}

interface PaneShortcutItemsOptions {
  filterQuery?: string;
  /**
   * The query the rows are for: the functions kept out of browse are offered
   * too, as the catalog lists them, and one whose case it names opens on it.
   */
  searchedQuery?: string;
  createOptions?: PaneTemplateCreateOptions;
  includePromptableTickerTemplates?: boolean;
}

export interface RootResultModel {
  items: ResultItem[];
  initialIdx: number;
  /** The query is a phrase that names the first row's function outright (`functionPhraseRow`). */
  namesFunction?: boolean;
}

export interface RootResultModelOptions {
  /** What a phrase naming a function is looked up with; omit to leave phrases to the search. */
  pluginRegistry?: FunctionPhraseOptions["pluginRegistry"];
  pushRoute?: FunctionPhraseOptions["pushRoute"];
  activeCollectionId: string | null;
  activeTickerData: TickerRecord | null | undefined;
  activeTickerSymbol: string | null;
  /** Natural-language fallback rows; omit to build the list without an AI section. */
  assist?: AssistRowHandlers | null;
  availableCommands: Command[];
  /** Builds one select/pin ticker row for a recent symbol. */
  buildRecentTickerItem?: (symbol: string) => ResultItem | null;
  /** Offers to bind a key to the typed text once it resolves to a command; omit to hide the row. */
  bindKey?: (query: string) => void;
  buildLayoutItems: (query: string, options?: { confirmDangerousActions?: boolean }) => ResultItem[];
  buildPaneSettingItems: (paneId: string | null, query: string) => ResultItem[];
  buildWindowModeItems: (arg: string) => ResultItem[];
  createPaneTemplateItem: (template: PaneTemplateDef, options?: PaneTemplateItemOptions) => ResultItem;
  createPluginCommandItem: (command: CommandDef, options?: { shortcutArg?: string }) => ResultItem;
  currentRoute: CommandBarRoute | null;
  executeCollectionCommand: (
    commandId: "add-watchlist" | "add-portfolio" | "remove-watchlist" | "remove-portfolio",
    rawInput?: string,
  ) => void | Promise<void>;
  getAvailablePaneShortcutTemplates: (query: string) => PaneTemplateDef[];
  /** The function code the query starts with, claimed by the parser or not (`leadingShortcutCode`). */
  leadingShortcutCode?: string | null;
  /** Looks a recorded `pane-template:<id>` entry back up among the templates the bar offers now. */
  getRecentPaneTemplate?: (id: string, arg?: string) => PaneTemplateDef | undefined;
  hasPaneSettings: (paneId: string) => boolean;
  localTickerSearchResultItems: (query?: string, options?: { category?: string; limit?: number }) => ResultItem[];
  nonShortcutPaneTemplateItems: (filterQuery?: string) => ResultItem[];
  openModeRoute: (screen: "ticker-search" | "layout", initialQuery?: string, payload?: Record<string, unknown>) => void;
  paneShortcutItems: (options?: PaneShortcutItemsOptions) => ResultItem[];
  pluginCommandItems: () => ResultItem[];
  pluginCommandResultItems: (command: CommandDef, shortcutArg: string) => ResultItem[];
  /** The install row for a code only an official plugin the user lacks answers to. */
  pluginInstallItem?: ResultItem | null;
  rootQuery: string;
  rootShortcutIntent: RootShortcutIntent;
  /** Rows from plugin search providers, already ordered by provider priority. */
  providerResultItems?: ResultItem[];
  /** Rows from providers that answer from memory, built with the keystroke. */
  providerMatchItems?: ResultItem[];
  runDirectCommand: (command: Command, arg: string) => void;
  runSecurityDescriptionShortcut: OpenDescription;
  state: AppState;
  tickerActionItems: () => ResultItem[];
}

/**
 * The row that opens a function's code as a ticker instead (`FB as a ticker`, `CATL as a ticker`): the
 * security search for the code.
 */
function tickerCodeItem(
  code: string,
  availableCommands: Command[],
  openModeRoute: RootResultModelOptions["openModeRoute"],
): ResultItem | null {
  if (!TICKER_SHAPED_CODE.test(code) || !availableCommands.some((command) => command.id === "security-description")) return null;
  return {
    id: `ticker-code:${code}`,
    label: zhOnlyTemplate("{code} as a ticker", { code }),
    detail: "Open security details after resolving a ticker",
    category: "Search",
    kind: "command",
    action: () => openModeRoute("ticker-search", code, SECURITY_DESCRIPTION_SEARCH),
  };
}

/** An in-flight or answered request keeps its rows even if the heuristic lapses. */
function isAssistSectionVisible(
  assist: AssistRowHandlers,
  query: string,
  resultCount: number,
  hasShortcutIntent: boolean,
  leadingCode: string | null,
): boolean {
  if (!query.trim()) return false;
  if (assist.state.status !== "idle" && assist.state.query === query.trim()) return true;
  // A resolved shortcut is the user speaking the command language, so nothing is
  // asked of the AI, and a sign-up offer must not outrank that exact match.
  if (hasShortcutIntent) return false;
  if (parseExplicitVenueQuery(query) != null) return false;
  if (!assist.enabled) {
    // Text led by a function code (`MOST foo`) is a command gone wrong, not a
    // question, so the sign-up offer would be the only row and take Enter.
    if (leadingCode && !isQuestionLike(query)) return false;
    // Signed out there is nothing to wait for, so the older heuristic still picks
    // the queries worth offering a sign-up row for.
    return shouldShowAssistRow({ query, resultCount });
  }
  return assist.auto;
}

/**
 * "Add 4 symbols to a watchlist", which runs AW on the list as its entries, Bloomberg's codes kept whole; the sheet's
 * cells it left out (`N/A`, `#REF!`, `Subtotal`) are named after them.
 */
function pastedListItem(
  { symbols, skipped }: PastedRootList,
  executeCollectionCommand: RootResultModelOptions["executeCollectionCommand"],
): ResultItem {
  const shown = symbols.slice(0, 6).join(", ");
  const listed = symbols.length > 6 ? tf("{shown} and {count} more", { shown, count: symbols.length - 6 }) : shown;
  return {
    id: `pasted-list:${symbols.length}:${symbols[0]}`,
    label: tf("Add {count} symbols to a watchlist", { count: symbols.length }),
    detail: skipped.length > 0 ? tf("{listed} · leaves out {skipped}", { listed, skipped: skipped.join(" ") }) : listed,
    category: PASTED_LIST_CATEGORY,
    kind: "action",
    action: () => { void executeCollectionCommand("add-watchlist", symbols.join(", ")); },
  };
}

/**
 * The text a key would replay. An inferred ticker is left out on purpose: the
 * key should follow the focused ticker at press time, not freeze today's.
 */
function buildBindKeyItem(
  intent: Exclude<RootShortcutIntent, { kind: "none" }>,
  bindKey: (query: string) => void,
): ResultItem {
  const query = intent.kind !== "inferred-complete" && intent.argText
    ? `${intent.prefix} ${intent.argText}`
    : intent.prefix;
  return {
    id: `bind-key:${query}`,
    label: tf("Bind a key to {query}", { query }),
    detail: intent.kind === "inferred-complete"
      ? tf("{action} for the focused ticker, on a key of your choice", { action: shortcutActionLabel(intent) })
      : tf("{action}, on a key of your choice", { action: shortcutActionLabel(intent) }),
    category: "Keybindings",
    kind: "action",
    defaultSelectable: false,
    action: () => bindKey(query),
  };
}

/** Words a query asks for the app's settings with. */
const CONFIG_QUERY_WORDS = new Set(["config", "configuration", "preferences", "prefs"]);

/** The commands that open or change one of the app's settings, in the order a settings query lists them: choices first. */
const APP_SETTING_COMMAND_IDS = [
  "theme", "language", "base-currency", "header-market", "release-channel", "cycle-chart-renderer", "toggle-value-flashing", "toggle-market-colors", "toggle-since-last-visit", "toggle-newest-period",
  "toggle-status-bar", "toggle-presentation-mode", "font-size-increase", "font-size-decrease", "toggle-crash-reports",
  "toggle-usage-counts", "check-for-updates",
];

/**
 * Ranks a provider's in-memory rows with the local matches without reordering
 * them: the provider decided which rows answer and in what order, so the block
 * moves as one to where its best row would rank. A block none of whose rows
 * the bar's own matching finds still shows, after the local matches.
 */
function rankMatchBlock(
  localItems: ResultItem[],
  blockItems: ResultItem[],
  query: string,
): ResultItem[] {
  const namedViews = localItems.filter((item) => item.exactViewMatch);
  const searchable = namedViews.length ? localItems.filter((item) => !item.exactViewMatch) : localItems;
  if (blockItems.length === 0) {
    return [...namedViews, ...fuzzyFilter(searchable, query, rootItemSearchText, (item) => item.label, rootItemIsFunction)];
  }
  const block = new Set(blockItems);
  const ranked = fuzzyFilter([...searchable, ...blockItems], query, rootItemSearchText, (item) => item.label, rootItemIsFunction);
  const firstBlockIndex = ranked.findIndex((item) => block.has(item));
  const local = ranked.filter((item) => !block.has(item));
  if (firstBlockIndex < 0) return [...namedViews, ...local, ...blockItems];
  return [...namedViews, ...local.slice(0, firstBlockIndex), ...blockItems, ...local.slice(firstBlockIndex)];
}

function rootItemSearchText(item: ResultItem): string {
  return `${item.label} ${item.searchText || ""} ${item.detail} ${item.right || ""}`;
}

function rootItemIsFunction(item: ResultItem): boolean {
  return item.kind === "command" || item.category === "Panes";
}

/** Kept short: the empty bar is still a browse list of everything below. */
const MAX_RECENT_TICKER_ROWS = 4;
const MAX_RECENT_PANE_ROWS = 4;

function buildRecentResultItems(options: {
  buildRecentTickerItem?: (symbol: string) => ResultItem | null;
  createPaneTemplateItem: (template: PaneTemplateDef, options?: PaneTemplateItemOptions) => ResultItem;
  getRecentPaneTemplate?: (id: string, arg?: string) => PaneTemplateDef | undefined;
  recentCommands: AppState["config"]["recentCommands"];
  recentTickers: string[];
}): { items: ResultItem[]; codes: string[] } {
  const {
    buildRecentTickerItem = () => null,
    createPaneTemplateItem,
    getRecentPaneTemplate = () => undefined,
    recentCommands,
    recentTickers,
  } = options;
  const items: ResultItem[] = [];
  // The codes of the recent panes that open as their code alone does, which the groups below then leave out.
  const codes: string[] = [];
  for (const symbol of recentTickers) {
    if (items.length >= MAX_RECENT_TICKER_ROWS) break;
    const item = buildRecentTickerItem(symbol);
    // Two recent keys can be one saved ticker.
    if (item && !items.some((shown) => shown.id === item.id)) items.push({ ...item, category: "Suggested" });
  }
  let paneRows = 0;
  for (const recent of recentCommands) {
    if (paneRows >= MAX_RECENT_PANE_ROWS) break;
    if (!recent.id.startsWith("pane-template:")) continue;
    // Only a template the bar would offer now: its plugin enabled, and able
    // to open for that argument.
    const template = getRecentPaneTemplate(recent.id.slice("pane-template:".length), recent.arg);
    if (!template) continue;
    const arg = recentPaneTemplateArg(template, recent.arg);
    const item = createPaneTemplateItem(template, {
      showShortcut: true,
      ...(arg ? { createOptions: { arg } } : {}),
    });
    items.push({
      ...item,
      id: arg ? `recent:${recent.id}:${arg}` : `recent:${recent.id}`,
      label: arg ? `${item.label} ${arg}` : item.label,
      category: "Suggested",
    });
    if (!arg && item.shortcutQuery) codes.push(item.shortcutQuery.toUpperCase());
    paneRows += 1;
  }
  return { items, codes };
}

export function buildRootResultModel(options: RootResultModelOptions): RootResultModel {
  const {
    activeCollectionId,
    activeTickerData,
    activeTickerSymbol,
    assist,
    availableCommands,
    bindKey,
    buildLayoutItems,
    buildRecentTickerItem,
    buildPaneSettingItems,
    buildWindowModeItems,
    createPaneTemplateItem,
    createPluginCommandItem,
    currentRoute,
    executeCollectionCommand,
    getAvailablePaneShortcutTemplates,
    getRecentPaneTemplate,
    hasPaneSettings,
    leadingShortcutCode = null,
    localTickerSearchResultItems,
    nonShortcutPaneTemplateItems,
    openModeRoute,
    paneShortcutItems,
    pluginCommandItems,
    pluginCommandResultItems,
    pluginInstallItem,
    pluginRegistry,
    pushRoute,
    rootQuery,
    rootShortcutIntent,
    providerResultItems = [],
    providerMatchItems = [],
    runDirectCommand,
    runSecurityDescriptionShortcut,
    state,
    tickerActionItems,
  } = options;

  if (currentRoute) {
    return { items: [], initialIdx: 0 };
  }

  const commandToItem = createRootCommandItemBuilder({
    activeCollectionId,
    activeTickerData,
    activeTickerSymbol,
    hasPaneSettings,
    query: rootQuery,
    runDirectCommand,
    state,
  });

  const items: ResultItem[] = [];
  // A command typed after its ticker (`MC FP Equity DES`) lists as typed first (`DES MC:EPA`).
  const match = matchPrefix(commandShortcutQuery(rootQuery, rootShortcutIntent), availableCommands);
  // A pasted list, which the bar flattens into one line, leads with adding its symbols. The AI is still offered.
  const pastedList = rootShortcutIntent.kind === "none" && !match && rootQuery ? pastedRootList(rootQuery) : null;
  let initialIdx = 0;
  let namesFunction = false;
  // Off when the code's own rows only say why the argument opens nothing (`PF Nope`).
  let shortcutRuns = true;
  const shortcutItem = buildRootShortcutItem({
    activeCollectionId,
    activeTickerSymbol,
    createPaneTemplateItem,
    createPluginCommandItem,
    executeCollectionCommand,
    rootShortcutIntent,
    runSecurityDescriptionShortcut,
    state,
  });

  if (rootShortcutIntent.kind !== "none" && rootShortcutIntent.source === "pane-template" && shortcutItem) {
    const matchingTemplates = getAvailablePaneShortcutTemplates(rootQuery);
    const templateItems = matchingTemplates.length > 0
      ? matchingTemplates.map((template) => createPaneTemplateItem(template, {
        category: "Panes",
        createOptions: shortcutArgument(rootShortcutIntent) ? { arg: shortcutArgument(rootShortcutIntent) } : undefined,
        showShortcut: true,
        shortcutExecution: true,
      }))
      : [shortcutItem];
    if (rootShortcutIntent.tickerFirst && rootShortcutIntent.argText) {
      for (const item of templateItems) {
        if (!item.disabled) item.right = `${rootShortcutIntent.prefix} ${rootShortcutIntent.argText}`;
      }
    }
    shortcutRuns = templateItems.some((item) => !item.disabled);
    if (rootShortcutIntent.plainLanguage && shortcutRuns && rootShortcutIntent.argText) {
      const symbol = rootShortcutIntent.argText;
      const comparison = rootShortcutIntent.prefix === "RV";
      for (const item of templateItems) {
        if (item.disabled) continue;
        const chart = rootShortcutIntent.prefix === "GP";
        item.lookup = chart ? "chart" : "function";
        if (!comparison) item.prefetchInstrument = lookupInstrument(symbol);
        item.label = comparison ? zhOnlyTemplate("Compare {symbols}", { symbols: symbol.split(",").map(companyLabel).join(getLanguage() === "zh-CN" ? "、" : " and ") })
          : chart ? zhOnlyTemplate("Chart {symbol}", { symbol: companyLabel(symbol) })
          : zhOnlyTemplate("{label} for {symbol}", { label: item.translate === false ? item.label : zhOnlyText(item.label), symbol: companyLabel(symbol) });
      }
      if (!comparison && availableCommands.some((command) => command.id === "security-description")) {
        templateItems.push(overviewResult(symbol, runSecurityDescriptionShortcut));
      }
    }
    const codeAlone = shortcutLookupText(rootQuery.trim()).toUpperCase() === rootShortcutIntent.prefix;
    const relatedTemplateItems = codeAlone
      ? paneShortcutItems({
        filterQuery: shortcutLookupText(rootQuery),
        includePromptableTickerTemplates: true,
      })
      : [];
    // CATL is Catalysts and CATL's own name for itself, as FB is Send Feedback and a ticker: the listing is the
    // row under the function, which Enter still opens.
    const tickerItem = codeAlone ? tickerCodeItem(rootShortcutIntent.prefix, availableCommands, openModeRoute) : null;
    items.push(...templateItems, ...(tickerItem ? [tickerItem] : []), ...relatedTemplateItems);
  } else if (
    rootShortcutIntent.kind !== "none"
    && rootShortcutIntent.source === "plugin-command"
    && shortcutItem
  ) {
    const dynamicItems = pluginCommandResultItems(rootShortcutIntent.command, rootShortcutIntent.argText);
    items.push(...(dynamicItems.length > 0 ? dynamicItems : [shortcutItem]));
  } else if (match && match.command.id === "layout") {
    items.push(...buildLayoutItems(match.arg, { confirmDangerousActions: true }));
  } else if (match && match.command.id === "window-mode") {
    items.push(...buildWindowModeItems(match.arg));
  } else if (match && match.command.id === "theme") {
    initialIdx = 0;
  } else if (match && (match.command.id === "language" || match.command.id === "base-currency")) {
    const item = commandToItem(match.command, match.arg);
    if (item) items.push(item);
  } else if (match && match.command.id === "security-description") {
    if (shortcutItem) {
      items.push(shortcutItem);
    }
    if (!match.arg && !shortcutItem) {
      items.push({
        id: "search-hint",
        label: "Type a ticker symbol",
        detail: "Open security details after resolving a ticker",
        category: "Search",
        kind: "command",
        action: () => openModeRoute("ticker-search", "", SECURITY_DESCRIPTION_SEARCH),
      });
    } else if (match.arg && !shortcutItem) {
      items.push(...localTickerSearchResultItems(match.arg, { limit: 6 }));
    }
  } else if (match && isCollectionCommand(match.command.id)) {
    if (shortcutItem) items.push(shortcutItem);
  } else if (match && match.command.id === "help") {
    // HELP alone is the Help pane; HELP <fn> leads with the function's card.
    const helpItems = buildHelpArgumentItems(match.arg);
    items.push(...helpItems);
    if (!match.arg || helpItems.every((item) => item.disabled)) {
      const item = commandToItem(match.command);
      if (item) items.push(item);
    }
  } else if (match && !match.command.hasArg) {
    const item = commandToItem(match.command);
    if (item) items.push(item);
    // FB is Send Feedback and a ticker too (VF, SB and CR are companies): the ticker is the row under the command,
    // which Enter still runs, for someone who typed the code meaning the listing.
    const tickerItem = match.arg ? null : tickerCodeItem(shortcutLookupText(rootQuery.trim()).toUpperCase(), availableCommands, openModeRoute);
    if (tickerItem) items.push(tickerItem);
  } else if (!rootQuery) {
    // One row per function: a code a group above already runs as it is (a
    // recent CHAT, Start Here's PF) is not listed again in the groups below.
    const listedCodes = new Set<string>();
    const unlisted = (item: ResultItem) => !item.shortcutQuery || !listedCodes.has(item.shortcutQuery.toUpperCase());
    if (rootShortcutIntent.kind === "none") {
      const recent = buildRecentResultItems({
        buildRecentTickerItem,
        createPaneTemplateItem,
        getRecentPaneTemplate,
        recentCommands: state.config.recentCommands ?? [],
        recentTickers: state.recentTickers ?? [],
      });
      items.push(...recent.items);
      for (const code of recent.codes) listedCodes.add(code);
    }
    items.push(...providerMatchItems);
    // Plain-word rows for the common first tasks, ahead of the codes, for the
    // first opens only. Each runs what its code's own row runs.
    if (showsCommandBarIntro(state.config)) {
      const startHere = buildStartHereItems({
        templatesForCode: getAvailablePaneShortcutTemplates,
        createTemplateItem: (template) => createPaneTemplateItem(template, { showShortcut: true }),
        lookUpCompany: availableCommands.some((command) => command.id === "security-description")
          ? () => openModeRoute("ticker-search", "", SECURITY_DESCRIPTION_SEARCH)
          : null,
      }).filter(unlisted);
      items.push(...startHere);
      for (const item of startHere) if (item.shortcutQuery) listedCodes.add(item.shortcutQuery.toUpperCase());
    }
    items.push(...paneShortcutItems().filter(unlisted));
    for (const command of availableCommands) {
      const item = commandToItem(command);
      if (item && unlisted(item)) items.push(item);
    }
    items.push(...tickerActionItems());
    items.push(...pluginCommandItems());
  } else {
    // Quit answers only its own words, `quit` and `exit` (matched above): a
    // partial query (`q`, `e`, `ex`) never makes it the row Enter runs.
    const commandItems = availableCommands
      .filter((command) => command.id !== "quit")
      .map((command) => commandToItem(command))
      .filter((item): item is ResultItem => item !== null);
    // Ambiguous removal searches ("remove IN", "remove F", "remove PAN") can
    // fuzzy-match plugin or layout commands through stop-word drops, detail
    // words, or prefixes. Keep them available by hand while allowing Enter
    // only on an exact command label such as "Remove Pane".
    const terms = functionQueryTerms(rootQuery);
    const removeWord = t("Remove").toLowerCase();
    const asksToRemove = terms.some((word) => word === "remove"
      || (removeWord !== "remove" && (/^[a-z]+$/.test(removeWord) ? word === removeWord : word.includes(removeWord))));
    const normalizedQuery = rootQuery.trim().toLowerCase().replace(/\s+/g, " ");
    const matchesExactLabel = (item: ResultItem) => (item.translate === false
      ? [item.label, ...(item.searchAliases ?? [])]
      : [item.label, t(item.label), zhOnlyText(item.label)]
    ).some((label) => label.trim().toLowerCase().replace(/\s+/g, " ") === normalizedQuery);
    const guardRemovalDefault = (item: ResultItem) =>
      asksToRemove && !matchesExactLabel(item) ? { ...item, defaultSelectable: false } : item;
    const pluginItems = pluginCommandItems().map(guardRemovalDefault);
    // A layout action that is also a command (Add a Desk, DESK) is listed once, as the command.
    const commandRows = new Set([...commandItems, ...pluginItems].map((item) => `${item.label}\u0000${item.right ?? ""}`));
    const layoutItems = buildLayoutItems("", { confirmDangerousActions: true })
      .filter((item) => !commandRows.has(`${item.label}\u0000${item.right ?? ""}`))
      .map(guardRemovalDefault);
    const allItems = [
      ...commandItems,
      ...layoutItems,
      ...buildPaneSettingItems(state.focusedPaneId, rootQuery),
      ...paneShortcutItems({ includePromptableTickerTemplates: true, searchedQuery: rootQuery }),
      ...nonShortcutPaneTemplateItems(),
      ...tickerActionItems(),
      ...pluginItems,
    ];
    const options = pluginRegistry && pushRoute
      ? { query: rootQuery, activeTickerSymbol, rows: allItems, pluginRegistry, config: state.config, pushRoute }
      : null;
    const shortcuts = shortcutHelpRow(rootQuery, commandItems);
    if (shortcuts) items.push(shortcuts);
    const prices = options && pricePhraseRows(options);
    const phraseRow = options && !prices && functionPhraseRow(options);
    if (prices) items.push(...prices);
    if (phraseRow) items.push(phraseRow);
    namesFunction = !!shortcuts || !!prices?.length || !!phraseRow;
    if (pastedList) items.push(pastedListItem(pastedList, executeCollectionCommand));
    // `config` asks for the app's settings: each one, a choice to open first, ahead of Export and Import Config,
    // which its words match by name and which write or replace a whole file.
    const settingsQuery = rootQuery.trim().toLowerCase();
    if (CONFIG_QUERY_WORDS.has(settingsQuery) || settingsQuery === t("Config").toLowerCase()
      || settingsQuery === t("Settings").toLowerCase()) {
      const byId = new Map(commandItems.map((item) => [item.id, item]));
      items.push(...APP_SETTING_COMMAND_IDS.flatMap((id) => byId.get(id) ?? []));
    }
    const ranked = rankMatchBlock(allItems, providerMatchItems, rootQuery);
    // Keep description matches available by hand, without letting a setting take Enter.
    items.push(...(prices || shortcuts ? ranked.map((item) => ({ ...item, defaultSelectable: false })) : ranked));
  }

  const shortcutClaimedQuery = rootShortcutIntent.kind !== "none";
  if (shortcutClaimedQuery && shortcutRuns && rootShortcutIntent.prefix === shortcutLookupText(rootQuery.trim()).toUpperCase()) {
    const index = items.findIndex((item) => isDefaultSelectable(item) && (item.kind === "command" || item.kind === "action"));
    const item = items[index];
    if (item && item.shortcutQuery !== rootShortcutIntent.prefix) {
      items[index] = { ...item, shortcutQuery: rootShortcutIntent.prefix };
    }
  }
  // Counted before the provider rows: they arrive whenever the network answers,
  // and an assist offer must not appear and vanish as they land.
  const matchCount = items.length;
  // Text the parser can run is text a key can run, so the offer sits under the
  // match it would replay. Never the default selection: Enter still runs the
  // command itself.
  if (bindKey && shortcutClaimedQuery && shortcutRuns && !rootShortcutIntent.plainLanguage && rootShortcutIntent.kind !== "ambiguous") {
    items.push(buildBindKeyItem(rootShortcutIntent, bindKey));
  }
  // A resolved prefix means the user is speaking the command language, so
  // only providers that asked to answer after that code add rows, below the
  // code's own.
  if (shortcutClaimedQuery) {
    items.push(...providerMatchItems);
  }
  items.push(...providerResultItems);

  // Built from the local matches, then placed above them: the AI turns the
  // typed sentence into commands, so its answer leads the list. Its Thinking
  // placeholder holds the rows from the start, and the root selection effect
  // follows rows by identity when the answer renumbers what sits below.
  const assistItems = assist
    && isAssistSectionVisible(
      assist,
      rootQuery,
      matchCount,
      shortcutClaimedQuery,
      leadingShortcutCode,
    )
    ? buildAssistResultItems({ ...assist, query: rootQuery })
    : [];

  // Added last, so everything above is built exactly as it would be without
  // it; its section sorts ahead of the rest.
  const installItems = pluginInstallItem ? [pluginInstallItem] : [];
  return { items: dedupeById([...installItems, ...assistItems, ...items]), initialIdx, namesFunction };
}
