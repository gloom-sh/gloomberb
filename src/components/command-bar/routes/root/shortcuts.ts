import { getLanguage, t } from "../../../../i18n";
import { isThirdPartyPlugin } from "../../../../plugins/external-runtime";
import type { CommandDef, PaneTemplateDef } from "../../../../types/plugin";
import { plainPaneQuery, shortcutLookupText, shortcutTickerArgument, tickerFirstQuery } from "./ticker-first";
import { kindFromListingSyntax } from "../../../../tickers/instrument-kind";
import { isRoundTheClockCoin } from "../../../../utils/crypto-pair";
import { parsePublicTickerKey } from "../../../../utils/exchanges";
import { getCommandPrefixes, type Command } from "../../commands/registry";
import { getPaneTemplateDisplayLabel, needsMoreThanFocusedTicker, paneTemplateShortcutPrefixes } from "../../pane-templates/items";

export type RootShortcutArgKind = "text" | "ticker" | "ticker-list";
type ShortcutIntentKind = "none" | "complete" | "inferred-complete" | "partial" | "ambiguous";

interface ShortcutIntentBase {
  kind: Exclude<ShortcutIntentKind, "none">;
  prefix: string;
  label: string;
  description: string;
  argKind: RootShortcutArgKind | null;
  argPlaceholder?: string;
  argText: string;
  completionQuery: string | null;
  /** The ticker in focus the argument was filled with, when none was typed. */
  inferredArg?: string;
  /** Typed in Bloomberg's order, the ticker before the code (`MC FP Equity DES`). */
  tickerFirst?: true;
  /** A plain-language request, distinct from an explicitly typed function code. */
  plainLanguage?: true;
}

interface CommandShortcutIntent extends ShortcutIntentBase {
  source: "command";
  command: Command;
}

interface PaneTemplateShortcutIntent extends ShortcutIntentBase {
  source: "pane-template";
  template: PaneTemplateDef;
  ownerId?: string;
}

interface PluginCommandShortcutIntent extends ShortcutIntentBase {
  source: "plugin-command";
  command: CommandDef;
}

export type ShortcutIntent =
  | { kind: "none" }
  | CommandShortcutIntent
  | PaneTemplateShortcutIntent
  | PluginCommandShortcutIntent;

export function shortcutActionLabel(intent: Exclude<ShortcutIntent, { kind: "none" }>): string {
  return intent.source === "pane-template" && getLanguage() === "zh-CN" && isThirdPartyPlugin(intent.ownerId)
    ? intent.label
    : t(intent.label);
}

export function isBareCapitalCode(query: string): boolean {
  return /^[A-Z0-9]*[A-Z][A-Z0-9]*$/.test(shortcutLookupText(query.trim()));
}

/**
 * The query a command runs as: one typed ticker first (`MC FP Equity DES`) in the code's own order
 * (`DES MC:EPA`), so it lists, searches and opens on Enter as the code typed first does, as a pane's code typed after its ticker does (`MC FP Equity GP`).
 */
export function commandShortcutQuery(query: string, intent: ShortcutIntent): string {
  if (intent.kind === "none" || intent.source !== "command") return query;
  return intent.argText ? `${intent.prefix} ${intent.argText}` : intent.prefix;
}

interface ShortcutParseCandidate {
  prefix: string;
  label: string;
  description: string;
  argKind: RootShortcutArgKind | null;
  argPlaceholder?: string;
  source: "command" | "pane-template" | "plugin-command";
  command?: Command;
  pluginCommand?: CommandDef;
  template?: PaneTemplateDef;
}

function normalizeShortcutPrefix(value: string): string {
  return value.trim().toUpperCase();
}

function mapPlaceholderToArgKind(value: string | undefined): RootShortcutArgKind | null {
  if (value === "ticker") return "ticker";
  if (value === "tickers") return "ticker-list";
  if (value) return "text";
  return null;
}

export function getPaneShortcutArgKind(template: PaneTemplateDef): RootShortcutArgKind | null {
  return template.shortcut?.argKind ?? mapPlaceholderToArgKind(template.shortcut?.argPlaceholder);
}

export function getCommandShortcutArgKind(command: Command): RootShortcutArgKind | null {
  return mapPlaceholderToArgKind(command.argPlaceholder) ?? (command.hasArg ? "text" : null);
}

export function getPluginCommandShortcutArgKind(command: CommandDef): RootShortcutArgKind | null {
  return command.shortcutArg?.kind ?? (command.shortcutArg ? "text" : null);
}

function inferShortcutArg(argKind: RootShortcutArgKind | null, activeTicker: string | null, issuer = false): string | null {
  if (!activeTicker) return null;
  if (argKind === "ticker" || argKind === "ticker-list" || (issuer && argKind === "text")) {
    return activeTicker;
  }
  return null;
}

function buildShortcutCandidates(
  commands: Command[],
  pluginCommands: CommandDef[],
  paneTemplates: PaneTemplateDef[],
): ShortcutParseCandidate[] {
  return [
    ...commands
      .flatMap((command) => getCommandPrefixes(command).map((prefix) => ({
        prefix: normalizeShortcutPrefix(prefix),
        label: command.label,
        description: command.description,
        argKind: getCommandShortcutArgKind(command),
        argPlaceholder: command.argPlaceholder,
        source: "command" as const,
        command,
      }))),
    ...pluginCommands
      .filter((command) => command.shortcut?.trim().length)
      .map((command) => ({
        prefix: normalizeShortcutPrefix(command.shortcut!),
        label: command.label,
        description: command.description ?? "",
        argKind: getPluginCommandShortcutArgKind(command),
        argPlaceholder: command.shortcutArg?.placeholder,
        source: "plugin-command" as const,
        pluginCommand: command,
      })),
    ...paneTemplates
      .filter((template) => template.shortcut?.prefix)
      .flatMap((template) => paneTemplateShortcutPrefixes(template).map((prefix) => ({
        prefix: normalizeShortcutPrefix(prefix),
        label: getPaneTemplateDisplayLabel(template),
        description: template.description,
        argKind: getPaneShortcutArgKind(template),
        argPlaceholder: template.shortcut?.argPlaceholder,
        source: "pane-template" as const,
        template,
      }))),
  ].sort((a, b) => b.prefix.length - a.prefix.length);
}

/**
 * The function code the text starts with, whatever follows it: `MOST foo`
 * leads with MOST though MOST takes no argument. Null for any other text.
 */
export function leadingShortcutCode({
  query,
  commands,
  pluginCommands = [],
  paneTemplates,
}: {
  query: string;
  commands: Command[];
  pluginCommands?: CommandDef[];
  paneTemplates: PaneTemplateDef[];
}): string | null {
  const first = shortcutLookupText(query.trim()).split(/\s+/)[0]?.toUpperCase();
  if (!first) return null;
  return buildShortcutCandidates(commands, pluginCommands, paneTemplates)
    .find((candidate) => candidate.prefix === first)?.prefix ?? null;
}

/** What a shortcut opens with: the argument typed, else the ticker in focus an issuer's function took. */
export function shortcutArgument(intent: Exclude<ShortcutIntent, { kind: "none" }>): string {
  return intent.argText || intent.inferredArg || "";
}

/** A function whose argument is a company it reports on, which opens on the ticker in focus when none is typed. */
function takesIssuer(template: PaneTemplateDef | undefined): boolean {
  return template?.shortcut?.focusedIssuer === true;
}

/**
 * Whether a ticker in focus can be a company an issuer's function reports on:
 * never an index, a currency or coin pair, a future or a coin (`^VIX`,
 * `EURUSD=X`, `EUR/USD`, `CL=F`, `BTC-USD`), with which CDS and TRACE open
 * market-wide.
 */
function canBeIssuer(symbol: string): boolean {
  const { symbol: bare, exchange } = parsePublicTickerKey(symbol);
  if (bare.includes("/") || isRoundTheClockCoin(symbol, exchange)) return false;
  return kindFromListingSyntax(symbol, exchange) == null;
}

export function parseRootShortcutIntent({
  query,
  commands,
  pluginCommands = [],
  paneTemplates,
  templateOwner,
  activeTicker,
  promptTicker = null,
}: {
  query: string;
  commands: Command[];
  pluginCommands?: CommandDef[];
  paneTemplates: PaneTemplateDef[];
  templateOwner?: (id: string) => string | undefined;
  activeTicker: string | null;
  /** The command prompt's instrument, used when a pane requires a ticker and the focused pane has none. */
  promptTicker?: string | null;
}): ShortcutIntent {
  const typed = query.trim();
  if (!typed) return { kind: "none" };

  const candidates = buildShortcutCandidates(commands, pluginCommands, paneTemplates);
  const leading = (text: string) => {
    const upper = text.toUpperCase();
    return candidates.find((candidate) => {
      if (upper === candidate.prefix) return true;
      return !!candidate.argKind && upper.startsWith(`${candidate.prefix} `);
    });
  };
  const lookup = shortcutLookupText(typed);
  let trimmed = lookup;
  let match = leading(trimmed);
  let plainLanguage = false;
  if (!match) {
    // Bloomberg's order, the ticker first: `NFE CDS`, `NFE US Equity CDS`.
    const tickerFirst = tickerFirstQuery(typed, (code) => candidates.some((candidate) => candidate.prefix === code && candidate.argKind
      && (candidate.argKind !== "text" || takesIssuer(candidate.template))));
    const reordered = tickerFirst ?? plainPaneQuery(typed);
    plainLanguage = !tickerFirst;
    match = reordered ? leading(reordered) : undefined;
    if (!reordered || !match) return { kind: "none" };
    trimmed = reordered;
  }

  const rawArg = trimmed.slice(match.prefix.length).trim();
  const argText = match.source === "plugin-command" ? rawArg : shortcutTickerArgument(rawArg, match.argKind);
  // A pane that requires a ticker takes the one already in the prompt, and so
  // does one that takes an issuer (CDS, TRACE). Another optional ticker stays
  // unbound, and other commands keep the focused ticker.
  const issuer = takesIssuer(match.template);
  const focused = promptTicker ?? activeTicker;
  const inferFrom = match.source === "pane-template"
    ? (match.template?.shortcut?.argOptional && !(issuer && focused && canBeIssuer(focused)) ? null : focused)
    : activeTicker;
  const inferredArg = inferShortcutArg(match.argKind, inferFrom, issuer);
  // A comparison takes the ticker in focus as its first and leaves room for the next.
  const completionQuery = inferredArg
    ? `${match.prefix} ${inferredArg}${match.template && needsMoreThanFocusedTicker(match.template) ? ", " : ""}` : null;

  let kind: Exclude<ShortcutIntentKind, "none">;
  if (argText.length > 0) {
    kind = match.argKind === "ticker-list" && /[,\n]\s*$/.test(trimmed) ? "partial" : "complete";
  } else if (completionQuery) {
    kind = "inferred-complete";
  } else {
    kind = "partial";
  }

  const base: ShortcutIntentBase = {
    kind,
    prefix: match.prefix,
    label: match.label,
    description: match.description,
    argKind: match.argKind,
    argPlaceholder: match.argPlaceholder,
    argText,
    completionQuery,
    ...(kind === "inferred-complete" && inferredArg && issuer ? { inferredArg } : {}),
    ...(trimmed !== lookup ? { tickerFirst: true as const } : {}),
    ...(plainLanguage ? { plainLanguage: true as const } : {}),
  };

  if (match.source === "command" && match.command) {
    return {
      ...base,
      source: "command",
      command: match.command,
    };
  }

  if (match.source === "plugin-command" && match.pluginCommand) {
    return {
      ...base,
      source: "plugin-command",
      command: match.pluginCommand,
    };
  }

  return {
    ...base,
    source: "pane-template",
    template: match.template!,
    ownerId: templateOwner?.(match.template!.id),
  };
}
