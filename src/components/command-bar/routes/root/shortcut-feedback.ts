import { removalSymbol } from "../../workflow/collection-symbol";
import { collectionDisplayNameById } from "../../../../i18n/workspace-names";
import { t, tf } from "../../../../i18n";
import type { AppState } from "../../../../state/app/context";
import { commandPromptTicker } from "../../../../layout/selected-ticker";
import { normalizeTickerInput } from "../../../../tickers/search";
import { qualifyBareNumericForExchange } from "../../../../sources/listing-symbols";
import {
  getCollectionCommandAction,
  getCollectionCommandKind,
  getCollectionCommandVerb,
  isCollectionCommand,
} from "../../helpers";
import {
  getPaneTemplateArgKind,
} from "../../pane-templates/items";
import { shortcutActionLabel, type ShortcutIntent } from "./shortcuts";
import type { CommandBarRoute } from "../../workflow/types";
import {
  resolvePreferredCollectionTarget,
  resolveSoleCollectionTarget,
} from "../../workflow/ops";

export function buildRootShortcutFeedback({
  activeCollectionId,
  activeTickerSymbol,
  currentRoute,
  rootShortcutIntent,
  state,
}: {
  activeCollectionId: string | null;
  activeTickerSymbol: string | null;
  currentRoute: CommandBarRoute | null;
  rootShortcutIntent: ShortcutIntent;
  state: AppState;
}): string | null {
  // Plain-language rows already show the company, action and matching shortcut.
  if (currentRoute || rootShortcutIntent.kind === "none" || rootShortcutIntent.plainLanguage) return null;

  if (rootShortcutIntent.source === "pane-template") {
    const action = shortcutActionLabel(rootShortcutIntent);
    const argKind = getPaneTemplateArgKind(rootShortcutIntent.template);
    if (argKind === "ticker") {
      if (rootShortcutIntent.template.shortcut?.argOptional && !rootShortcutIntent.argText && !rootShortcutIntent.inferredArg) {
        return tf("Shortcut: {action}", { action });
      }
      // Same ticker the intent inferred: the prompt's, so a linked desk counts.
      const inferFrom = commandPromptTicker(state)?.symbol ?? activeTickerSymbol;
      const rawArg = rootShortcutIntent.argText;
      const qualifiedArg = rawArg && rootShortcutIntent.template.shortcut?.defaultNumericExchange
        ? qualifyBareNumericForExchange(rawArg, rootShortcutIntent.template.shortcut.defaultNumericExchange) ?? rawArg
        : rawArg;
      const symbol = normalizeTickerInput(inferFrom, qualifiedArg);
      if (symbol) {
        return rootShortcutIntent.kind === "inferred-complete"
          ? tf("Shortcut: {action} for {symbol} · Tab to accept", { action, symbol })
          : tf("Shortcut: {action} for {symbol}", { action, symbol });
      }
      return rootShortcutIntent.template.shortcut?.openWithoutArg && !rootShortcutIntent.argText
        ? tf("Shortcut: {action}", { action })
        : tf("Shortcut: {action} · Enter to choose ticker", { action });
    }
    if (argKind === "ticker-list") {
      if (rootShortcutIntent.argText) {
        return tf("Shortcut: {action} · {argument}", { action, argument: rootShortcutIntent.argText });
      }
      const inferred = normalizeTickerInput(activeTickerSymbol, undefined);
      if (inferred) {
        return tf("Shortcut: {action} for {symbol} · Tab to accept", { action, symbol: inferred });
      }
      // INS alone opens its own view (the market's insider buying), not a prompt for tickers.
      return rootShortcutIntent.template.shortcut?.openWithoutArg
        ? tf("Shortcut: {action}", { action })
        : tf("Shortcut: {action} · Enter tickers", { action });
    }
    return tf("Shortcut: {action}", { action });
  }

  if (rootShortcutIntent.source === "plugin-command") {
    const action = t(rootShortcutIntent.label);
    return rootShortcutIntent.argText
      ? tf("Shortcut: {action} · {argument}", { action, argument: rootShortcutIntent.argText })
      : tf("Shortcut: {action}", { action });
  }

  if (rootShortcutIntent.command.id === "security-description") {
    const symbol = normalizeTickerInput(activeTickerSymbol, rootShortcutIntent.argText);
    if (symbol) {
      return rootShortcutIntent.kind === "inferred-complete"
        ? tf("Shortcut: {code} {symbol} · Tab to accept", { code: rootShortcutIntent.prefix, symbol })
        : tf("Shortcut: {code} {symbol}", { code: rootShortcutIntent.prefix, symbol });
    }
    return t("Shortcut: Description");
  }

  if (isCollectionCommand(rootShortcutIntent.command.id)) {
    const commandId = rootShortcutIntent.command.id;
    const action = getCollectionCommandAction(commandId);
    const kind = getCollectionCommandKind(commandId);
    const displayTicker = normalizeTickerInput(activeTickerSymbol, rootShortcutIntent.argText);
    const localTicker = displayTicker ? state.tickers.get(displayTicker) ?? null : null;
    const preferredTargetId = resolvePreferredCollectionTarget(
      state,
      kind,
      activeCollectionId,
      action,
      localTicker,
    ) ?? (commandId === "add-watchlist"
      ? resolveSoleCollectionTarget(
        state,
        kind,
        action,
        localTicker,
      )
      : null);
    const preferredTargetName = collectionDisplayNameById(state.config, preferredTargetId);
    if (displayTicker) {
      const symbol = action === "remove" ? removalSymbol(localTicker) ?? displayTicker : displayTicker;
      if (preferredTargetName) {
        return tf(action === "add" ? 'Shortcut: Add {symbol} to "{name}"' : 'Shortcut: Remove {symbol} from "{name}"', {
          symbol, name: preferredTargetName,
        });
      }
      return tf("Shortcut: {verb} {symbol} · choose {kind}", {
        verb: t(getCollectionCommandVerb(action)), symbol, kind: t(kind),
      });
    }
    return tf("Shortcut: {action}", { action: t(rootShortcutIntent.command.label) });
  }

  return null;
}
