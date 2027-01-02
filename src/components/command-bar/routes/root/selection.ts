import type {
  CommandDef,
  PaneTemplateCreateOptions,
  PaneTemplateDef,
} from "../../../../types/plugin";
import { isOtherVenueItem, listingChoiceQuery, matchesExplicitVenue, normalizeTickerInput, parseExplicitVenueQuery } from "../../../../tickers/search";
import { isKnownExchangeCode, typedExchangeVenue } from "../../../../utils/exchanges";
import { matchPrefix, type Command } from "../../commands/registry";
import {
  getCollectionCommandAction,
  isCollectionCommand,
  SECURITY_DESCRIPTION_SEARCH,
  type CollectionCommandId,
} from "../../helpers";
import { isDefaultSelectable, type ResultItem } from "../../list/model";
import { getPaneTemplateArgKind } from "../../pane-templates/items";
import { commandShortcutQuery, isBareCapitalCode, parseRootShortcutIntent, shortcutArgument, type ShortcutIntent } from "./shortcuts";
import { foldTypedText } from "../../../../utils/typed-text";
import { leadingRow, type LocalNames } from "../ticker-search/mainland";
import { tickerLookupText } from "./ticker-first";
import { overviewResult, type OpenDescription } from "./shortcut-items";
import { buildHelpArgumentItems } from "./help-items";
import { recordFunctionOpen } from "../../../../telemetry/usage-counts";
import { exactFunctionShortcut, isNamedListingRow, wordNamesCommand } from "../ticker-search/results";
import { zhOnlyTemplate } from "../../../../i18n/scoped-display";

export function isNumericFundQuery(query: string): boolean {
  return /^\d+\s+ETF$/i.test(foldTypedText(query).trim());
}

/** Where a row has the letters typed: as a word, at the start of one ("yields"), only inside one ("wly" in "newly"), or not at all. */
function lettersInRow(row: ResultItem, letters: string): "word" | "start" | "inside" | null {
  const text = [row.label, row.name, row.searchText, row.detail, row.right].join(" ").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f'’]/g, "");
  if (new RegExp(`(?<![a-z0-9])${letters}(?![a-z0-9])`).test(text)) return "word";
  if (new RegExp(`(?<![a-z0-9])${letters}`).test(text)) return "start";
  return text.includes(letters) ? "inside" : null;
}

/**
 * Whether the typed text is left for the user to choose from: several local listings share it, or the names
 * that could say so have not loaded and the function Enter would run only has the letters inside a word. Every
 * other row runs at once, whether or not the names ever load: the text names it, or the app reads the text as
 * asking for it ("config" for the settings), or finds it by spelling ("screeners").
 *
 * A listing is never picked for a name spelled in pinyin ("mao tai"), unless the one Enter would run is called
 * just that: "ping an" is an English name too.
 */
export function requiresListingChoice(
  query: string, rows: readonly ResultItem[], { matches, state, pinyin }: LocalNames,
): boolean {
  const text = foldTypedText(query).trim().toLowerCase();
  if (isNumericFundQuery(text)) {
    // Up to three digits, or a round thousand, is an index several funds track. Other numbers are one fund's code.
    return (matches?.fundCount ?? 0) > 1 || (state !== "answered" && /^(?:\d{1,3}|\d000)\s/.test(text));
  }
  if ((!pinyin && !/^[a-z]{3,}$/.test(text)) || wordNamesCommand(foldTypedText(query), rows)
    || rows.some((row) => exactFunctionShortcut(text, row))) return false;
  const lead = leadingRow(rows);
  const isListing = (row: ResultItem | undefined) => row?.kind === "ticker" || row?.kind === "search";
  if (pinyin && lead && isListing(lead)) {
    // Another listing with the words says they are a name. The leading one may be written without their spaces ("Hongkong Land").
    return lettersInRow(lead, pinyin.replaceAll(" ", " ?")) !== "word"
      || !rows.some((row) => isListing(row) && lettersInRow(row, pinyin) === "word");
  }
  const letters = lead?.kind === "action" || lead?.kind === "command" ? lettersInRow(lead, pinyin ?? text) : null;
  if ((matches?.listings.length ?? 0) > (pinyin ? 0 : 1)) return letters !== "word";
  if (state === "answered") return false;
  return lead ? letters === "inside" : state === "pending";
}

export function rootEnterSelection({
  query, renderedQuery, intent, highlighted, navigated, searchPending, resolveTyped,
}: {
  query: string;
  renderedQuery: string;
  intent: ShortcutIntent;
  highlighted?: ResultItem;
  navigated: boolean;
  searchPending: boolean;
  resolveTyped: (query: string) => ResultItem | null;
}): { selected?: ResultItem; typed: boolean; listingHighlighted: boolean; wait: boolean } {
  const queryChanged = query !== renderedQuery;
  const lookup = tickerLookupText(query);
  if (queryChanged && (isBareCapitalCode(query) || isNumericFundQuery(query) || /^[a-z]{2}$/i.test(lookup) || listingChoiceQuery(lookup))) {
    return { typed: false, listingHighlighted: false, wait: true };
  }
  if (!highlighted && !navigated && searchPending && isBareCapitalCode(query)) {
    return { typed: false, listingHighlighted: false, wait: true };
  }
  const tickerArgument = intent.kind !== "none" && intent.argKind === "ticker" ? intent.argText : null;
  const listing = listingChoiceQuery((tickerArgument === null ? null : normalizeTickerInput(null, tickerArgument)) ?? lookup);
  const choosingVenue = listing && !isKnownExchangeCode(listing.suffix) && !typedExchangeVenue(listing.suffix);
  const namedListing = tickerArgument !== null && !choosingVenue ? listing : null;
  const explicitVenue = parseExplicitVenueQuery(tickerArgument ?? lookup);
  const isTickerHighlight = highlighted?.kind === "ticker" || highlighted?.kind === "search";
  // A highlight and any navigation belong to the rendered query, even on the same exchange.
  const offVenueHighlight = isTickerHighlight && !navigated
    && (isOtherVenueItem(highlighted) || (explicitVenue != null && !matchesExplicitVenue(highlighted, explicitVenue)));
  const isOtherListing = offVenueHighlight || (namedListing && highlighted && !navigated && !isNamedListingRow(highlighted, namedListing));
  const selectableHighlight = highlighted && !queryChanged && !offVenueHighlight && (navigated || isDefaultSelectable(highlighted))
    ? highlighted
    : undefined;
  const listingHighlighted = !queryChanged && !isOtherListing
    && (selectableHighlight?.kind === "ticker" || selectableHighlight?.kind === "search");
  const writtenAsSymbol = tickerArgument !== null && /^\^?[A-Z0-9][A-Z0-9=.\-/]*$/.test(tickerArgument.trim());
  const nameAwaitingAnswer = searchPending && !queryChanged && tickerArgument !== null && !namedListing && !writtenAsSymbol;
  // For 300 ETF the directory decides whether the shortcut row can take Enter.
  const typed = !isNumericFundQuery(query) && !listingHighlighted && (queryChanged || (!navigated && !choosingVenue && tickerArgument !== null))
    && !nameAwaitingAnswer ? resolveTyped(query) : null;
  const selected = typed ?? selectableHighlight;
  return { selected, typed: typed !== null, listingHighlighted, wait: !selected && (queryChanged || (searchPending && !navigated)) };
}

interface PaneTemplateItemOptions {
  category?: string;
  createOptions?: PaneTemplateCreateOptions;
  showShortcut?: boolean;
  shortcutExecution?: boolean;
}

interface RootSelectionCommandOptions {
  activeTickerSymbol: string | null;
  promptTickerSymbol?: string | null;
  availableCommands: Command[];
  createPaneTemplateItem: (template: PaneTemplateDef, options?: PaneTemplateItemOptions) => ResultItem;
  createPluginCommandItem: (command: CommandDef, options?: { shortcutArg?: string }) => ResultItem;
  executeCollectionCommand: (commandId: CollectionCommandId, rawInput?: string) => void | Promise<void>;
  getAvailablePaneShortcutTemplates: (query: string) => PaneTemplateDef[];
  getAvailablePluginCommands: () => CommandDef[];
  openModeRoute: (
    screen: "ticker-search" | "layout",
    initialQuery?: string,
    payload?: Record<string, unknown>,
  ) => void;
  openPaneTemplateWorkflow: (template: PaneTemplateDef, options?: { arg?: string }) => void;
  pluginCommandResultItems: (command: CommandDef, shortcutArg: string) => ResultItem[];
  runDirectCommand: (command: Command, arg: string) => void;
  runSecurityDescriptionShortcut: OpenDescription;
  setRootQuery: (query: string) => void;
  startThemePicker: (arg: string) => void;
}

export function acceptRootShortcutTabAction(options: RootSelectionCommandOptions & {
  query: string;
}): boolean {
  const intent = parseRootShortcutIntent({
    query: options.query,
    commands: options.availableCommands,
    pluginCommands: options.getAvailablePluginCommands(),
    paneTemplates: options.getAvailablePaneShortcutTemplates(options.query),
    activeTicker: options.activeTickerSymbol,
    promptTicker: options.promptTickerSymbol,
  });
  if (intent.kind === "none") return false;
  if (intent.kind === "inferred-complete" && intent.completionQuery) {
    options.setRootQuery(intent.completionQuery);
    return true;
  }
  if (intent.source === "pane-template") {
    const argKind = getPaneTemplateArgKind(intent.template);
    if (argKind === "ticker") {
      options.openModeRoute("ticker-search", intent.argText, {
        action: "pane-template",
        templateId: intent.template.id,
      });
      return true;
    }
    if (argKind === "ticker-list" || intent.kind === "partial" || intent.kind === "ambiguous") {
      options.openPaneTemplateWorkflow(intent.template, { arg: intent.argText || undefined });
      return true;
    }
    return false;
  }

  if (intent.source === "plugin-command") {
    return false;
  }

  if (intent.command.id === "security-description") {
    options.openModeRoute("ticker-search", intent.argText, SECURITY_DESCRIPTION_SEARCH);
    return true;
  }
  if (isCollectionCommand(intent.command.id)) {
    options.openModeRoute("ticker-search", intent.argText, {
      action: "collection-command",
      commandId: intent.command.id,
    });
    return true;
  }
  return false;
}

export type RootSelectionSource = "assist" | "assist-fallback";

export function buildImmediateRootSelection(options: RootSelectionCommandOptions & {
  query: string;
  source?: RootSelectionSource;
}): ResultItem | null {
  const intent = parseRootShortcutIntent({
    query: options.query,
    commands: options.availableCommands,
    pluginCommands: options.getAvailablePluginCommands(),
    paneTemplates: options.getAvailablePaneShortcutTemplates(options.query),
    activeTicker: options.activeTickerSymbol,
    promptTicker: options.promptTickerSymbol,
  });
  if (intent.kind !== "none" && intent.source === "pane-template") {
    // An issuer's function opens on the ticker in focus it was given, as if typed.
    const arg = shortcutArgument(intent);
    return options.createPaneTemplateItem(intent.template, {
      category: "Panes",
      createOptions: arg ? { arg } : undefined,
      showShortcut: true,
      shortcutExecution: true,
    });
  }

  if (intent.kind !== "none" && intent.source === "plugin-command") {
    // Plugins can use the focused security when called without their original argument.
    if (options.source === "assist-fallback") return null;
    const dynamicItems = options.pluginCommandResultItems(intent.command, intent.argText);
    if (dynamicItems.length > 0) return dynamicItems[0] ?? null;
    return options.createPluginCommandItem(intent.command, {
      shortcutArg: intent.argText,
    });
  }

  // `MC FP Equity DES` runs as `DES MC:EPA`, as `MC FP Equity GP` opens GP.
  const match = matchPrefix(commandShortcutQuery(options.query, intent), options.availableCommands);
  if (!match) {
    return null;
  }

  if (match.command.id === "security-description") {
    if (intent.kind !== "none" && intent.plainLanguage) return overviewResult(match.arg, options.runSecurityDescriptionShortcut);
    if (!match.arg) {
      const inferredTicker = normalizeTickerInput(options.activeTickerSymbol, undefined);
      if (inferredTicker) {
        return {
          id: "security-description:inferred",
          label: inferredTicker,
          detail: `Open security details for ${inferredTicker}`,
          category: "Search",
          kind: "action",
          right: match.command.prefix,
          shortcutQuery: match.command.prefix,
          action: () => { void options.runSecurityDescriptionShortcut(inferredTicker); },
          secondaryAction: () => { void options.runSecurityDescriptionShortcut(inferredTicker, { forceNewPane: true }); },
        };
      }
      return {
        id: "security-description-route",
        label: "Description",
        detail: "Open security details for a ticker",
        category: "Search",
        kind: "command",
        action: () => options.openModeRoute("ticker-search", "", SECURITY_DESCRIPTION_SEARCH),
      };
    }
    return {
      id: `security-description:${match.arg}`,
      label: `${match.prefix} ${match.arg.toUpperCase()}`,
      detail: "Open security details or resolve the ticker",
      category: "Search",
      kind: "command",
      right: match.command.prefix,
      shortcutQuery: match.command.prefix,
      action: () => { void options.runSecurityDescriptionShortcut(match.arg); },
      secondaryAction: () => { void options.runSecurityDescriptionShortcut(match.arg, { forceNewPane: true }); },
    };
  }

  if (match.command.id === "theme") {
    return {
      id: "theme-picker",
      label: "Change Theme",
      detail: "Preview and apply themes",
      category: "Themes",
      kind: "command",
      action: () => {
        recordFunctionOpen({ shortcut: match.command.prefix, externalPluginId: null });
        options.startThemePicker(match.arg);
      },
    };
  }

  if (match.command.id === "language" || match.command.id === "base-currency") {
    return {
      id: `command:${match.command.id}`,
      label: match.command.label,
      detail: match.command.description,
      category: match.command.category,
      kind: "command",
      right: match.arg || match.command.prefix || undefined,
      shortcutQuery: match.command.prefix || undefined,
      action: () => options.runDirectCommand(match.command, match.arg),
    };
  }

  if (match.command.id === "layout") {
    return {
      id: "layout-route",
      label: "Layout Actions",
      detail: "Organize panes and saved layouts",
      category: "Layout",
      kind: "command",
      action: () => {
        recordFunctionOpen({ shortcut: match.command.prefix, externalPluginId: null });
        options.openModeRoute("layout", match.arg);
      },
    };
  }

  if (isCollectionCommand(match.command.id)) {
    if (options.source && (options.source === "assist-fallback" || !match.arg)) return null;
    const commandId = match.command.id;
    const displayTicker = normalizeTickerInput(options.activeTickerSymbol, match.arg);
    return {
      id: `shortcut:${commandId}:${displayTicker || ""}`,
      label: displayTicker
        ? zhOnlyTemplate(getCollectionCommandAction(commandId) === "add" ? "Add {symbol}" : "Remove {symbol}", { symbol: displayTicker })
        : match.command.label,
      detail: displayTicker ? "Resolve the ticker and apply it inline" : "Choose a ticker",
      category: match.command.category,
      kind: "command",
      right: match.command.prefix,
      shortcutQuery: match.command.prefix,
      action: () => {
        recordFunctionOpen({ shortcut: match.command.prefix, externalPluginId: null });
        void options.executeCollectionCommand(commandId, match.arg || undefined);
      },
    };
  }

  if (match.command.id === "help" && match.arg) {
    const item = buildHelpArgumentItems(match.arg).find((candidate) => !candidate.disabled);
    if (item) return item;
  }

  if (!match.command.hasArg || match.command.id === "help") {
    return {
      id: `command:${match.command.id}`,
      label: match.command.label,
      detail: match.command.description,
      category: match.command.category,
      kind: "command",
      right: match.command.prefix || undefined,
      shortcutQuery: match.command.prefix || undefined,
      action: () => options.runDirectCommand(match.command, ""),
    };
  }

  return null;
}
