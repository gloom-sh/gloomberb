import type { KeybindingsConfig } from "../../types/config";
import type { KeyboardShortcut } from "../../types/plugin";
import {
  isCoreKeybindingActionId,
  KEYBINDING_ACTIONS,
  PANE_ACTION_IDS,
  PLUGIN_ACTION_PREFIX,
  pluginShortcutActionId,
  type KeybindingActionDef,
} from "./actions";
import {
  isTypingChord,
  keyChordDigit,
  matchesKeyChord,
  parseKeyChord,
  serializeKeyChord,
  type KeyChord,
  type KeyChordEventLike,
} from "./chord";

export interface ResolvedKeybindingAction {
  id: string;
  /** Set for built-in actions. */
  def?: KeybindingActionDef;
  /** Set for actions a plugin registered. */
  pluginShortcut?: KeyboardShortcut;
  chords: KeyChord[];
  defaults: KeyChord[];
  /** The user replaced or removed the default chords. */
  custom: boolean;
}

export interface KeybindingCommand {
  chord: KeyChord;
  /** The chord text as written in the config, which is the map key. */
  text: string;
  /** Command bar text submitted when the chord is pressed. */
  query: string;
}

export type KeybindingIssue =
  | { kind: "invalid-chord"; target: string; text: string }
  | { kind: "unknown-action"; actionId: string }
  | { kind: "unbound-navigation"; actionId: string }
  | { kind: "typing-chord"; target: string; text: string }
  | { kind: "conflict"; chord: KeyChord; targets: string[] };

export interface ResolvedKeybindings {
  actions: ResolvedKeybindingAction[];
  actionsById: Map<string, ResolvedKeybindingAction>;
  commands: KeybindingCommand[];
  issues: KeybindingIssue[];
}

export type KeybindingMatch =
  | { kind: "action"; id: string; action: ResolvedKeybindingAction; digit: number | null }
  | { kind: "command"; command: KeybindingCommand };

export interface ResolveKeybindingsOptions {
  /** Plugin shortcuts to fold into the table, for listing and conflict checks. */
  pluginShortcuts?: Iterable<KeyboardShortcut>;
  /** The host the table is for. */
  host?: "terminal" | "desktop";
}

function pluginShortcutDefaultChord(shortcut: KeyboardShortcut): KeyChord {
  return {
    key: shortcut.key.toLowerCase(),
    ctrl: shortcut.ctrl === true,
    cmd: false,
    primary: false,
    alt: false,
    shift: shortcut.shift === true || (shortcut.key.length === 1 && shortcut.key !== shortcut.key.toLowerCase()),
  };
}

/** An override's chords. */
function parseChordList(
  value: string | string[] | null | undefined,
  target: string,
  issues: KeybindingIssue[],
): KeyChord[] | null {
  if (value === undefined) return null;
  if (value === null) return [];
  const texts = Array.isArray(value) ? value : [value];
  const chords: KeyChord[] = [];
  let invalid = false;
  for (const text of texts) {
    if (typeof text !== "string") continue;
    const chord = parseKeyChord(text);
    if (!chord) {
      issues.push({ kind: "invalid-chord", target, text });
      invalid = true;
      continue;
    }
    chords.push(chord);
  }
  return chords.length === 0 && invalid ? null : chords;
}

function parseDefaults(texts: readonly string[]): KeyChord[] {
  return texts.map((text) => {
    const chord = parseKeyChord(text);
    if (!chord) throw new Error(`Default keybinding "${text}" does not parse.`);
    return chord;
  });
}

const DEFAULT_CHORDS = new Map(KEYBINDING_ACTIONS.map((action) => [action.id, parseDefaults(action.defaults)]));
/** The chords only the terminal adds by default (`terminalDefaults`): Alt+G beside Ctrl+Shift+G. */
const TERMINAL_ONLY_CHORDS = new Map<string, KeyChord[]>(KEYBINDING_ACTIONS.map((action) => [action.id, parseDefaults(action.terminalDefaults ?? [])]));
const TERMINAL_DEFAULT_CHORDS = new Map(KEYBINDING_ACTIONS.map((action) => [
  action.id,
  [...DEFAULT_CHORDS.get(action.id)!, ...TERMINAL_ONLY_CHORDS.get(action.id)!],
]));

/** Whether `chord` is one of the terminal's own default chords of an action the user left as it is. */
function isTerminalOnlyDefault(action: ResolvedKeybindingAction, chord: KeyChord): boolean {
  return !action.custom && (TERMINAL_ONLY_CHORDS.get(action.id)?.includes(chord) ?? false);
}

/**
 * Two chords fire on the same keypress somewhere: identical, or one says
 * `CmdOrCtrl` where the other names Control or Command explicitly.
 */
export function keyChordsOverlap(left: KeyChord, right: KeyChord): boolean {
  if (left.key !== right.key || left.alt !== right.alt || left.shift !== right.shift) return false;
  if (left.primary && right.primary) return true;
  if (left.primary) return (right.ctrl || right.cmd) && !(right.ctrl && right.cmd);
  if (right.primary) return (left.ctrl || left.cmd) && !(left.ctrl && left.cmd);
  return left.ctrl === right.ctrl && left.cmd === right.cmd;
}

function resolveAction(
  def: KeybindingActionDef | undefined,
  pluginShortcut: KeyboardShortcut | undefined,
  id: string,
  defaults: KeyChord[],
  overrides: NonNullable<KeybindingsConfig["actions"]>,
  issues: KeybindingIssue[],
): ResolvedKeybindingAction {
  const override = parseChordList(overrides[id], id, issues);
  return {
    id,
    def,
    pluginShortcut,
    defaults,
    chords: override ?? defaults,
    custom: override !== null,
  };
}

function collectConflicts(actions: ResolvedKeybindingAction[], commands: KeybindingCommand[]): KeybindingIssue[] {
  const entries: Array<{ target: string; chord: KeyChord }> = [
    ...actions.flatMap((action) => action.chords.map((chord) => ({ target: action.id, chord }))),
    ...commands.map((command) => ({ target: `command:${command.text}`, chord: command.chord })),
  ];
  const reported = new Set<string>();
  const issues: KeybindingIssue[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    const targets = [entry.target];
    for (let other = index + 1; other < entries.length; other += 1) {
      const candidate = entries[other]!;
      if (candidate.target !== entry.target && keyChordsOverlap(entry.chord, candidate.chord)) {
        targets.push(candidate.target);
      }
    }
    if (targets.length < 2) continue;
    const key = `${serializeKeyChord(entry.chord)}|${[...new Set(targets)].sort().join(",")}`;
    if (reported.has(key)) continue;
    reported.add(key);
    issues.push({ kind: "conflict", chord: entry.chord, targets: [...new Set(targets)] });
  }
  return issues;
}

export function resolveKeybindings(
  config: KeybindingsConfig | undefined,
  options: ResolveKeybindingsOptions = {},
): ResolvedKeybindings {
  const issues: KeybindingIssue[] = [];
  const overrides = config?.actions ?? {};
  const hostActions = KEYBINDING_ACTIONS.filter((def) => (
    options.host === "desktop" ? !def.terminalOnly : options.host === "terminal" ? !def.desktopOnly : true
  ));
  // With no host the table is every host's at once (the CLI), so it has the terminal's chords too.
  const defaults = options.host === "desktop" ? DEFAULT_CHORDS : TERMINAL_DEFAULT_CHORDS;
  const actions: ResolvedKeybindingAction[] = hostActions.map((def) => resolveAction(
    def,
    undefined,
    def.id,
    defaults.get(def.id)!,
    overrides,
    issues,
  ));
  for (const action of actions) {
    if (action.def?.category === "Navigation" && action.chords.length === 0) {
      issues.push({ kind: "unbound-navigation", actionId: action.id });
    }
  }
  for (const shortcut of options.pluginShortcuts ?? []) {
    actions.push(resolveAction(
      undefined,
      shortcut,
      pluginShortcutActionId(shortcut.id),
      [pluginShortcutDefaultChord(shortcut)],
      overrides,
      issues,
    ));
  }
  for (const actionId of Object.keys(overrides)) {
    if (isCoreKeybindingActionId(actionId) || actionId.startsWith(PLUGIN_ACTION_PREFIX)) continue;
    issues.push({ kind: "unknown-action", actionId });
  }

  const commands: KeybindingCommand[] = [];
  for (const [text, query] of Object.entries(config?.commands ?? {})) {
    if (typeof query !== "string" || !query.trim()) continue;
    const chord = parseKeyChord(text);
    if (!chord) {
      issues.push({ kind: "invalid-chord", target: "commands", text });
      continue;
    }
    if (isTypingChord(chord)) {
      issues.push({ kind: "typing-chord", target: "commands", text });
      continue;
    }
    commands.push({ chord, text, query: query.trim() });
  }

  // A chord only the terminal adds by default gives way to one the user bound, a command or another action's own
  // keys: it is a second key (the action keeps Ctrl+Shift+G), so the user's binding keeps it, as a command keeps one
  // digit of the 1-9 family.
  const userChords = [...commands.map((command) => command.chord), ...actions.filter((action) => action.custom).flatMap((action) => action.chords)];
  for (const action of actions) {
    if (action.chords.some((chord) => isTerminalOnlyDefault(action, chord) && userChords.some((user) => keyChordsOverlap(user, chord)))) {
      action.chords = action.chords.filter((chord) => !isTerminalOnlyDefault(action, chord) || !userChords.some((user) => keyChordsOverlap(user, chord)));
    }
  }

  issues.push(...collectConflicts(actions, commands));

  return {
    actions,
    actionsById: new Map(actions.map((action) => [action.id, action])),
    commands,
    issues,
  };
}

/**
 * The first action or command whose chord the event is, in table order. Actions
 * win over commands, so a stray command binding never shadows a core key. The
 * one exception is a command on a single key of the 1-9 family (`Alt+1`):
 * that key was bound by hand, the family by default, so the command keeps it.
 */
export function matchKeybinding(resolved: ResolvedKeybindings, event: KeyChordEventLike): KeybindingMatch | null {
  for (const action of resolved.actions) {
    // Local controls own navigation; it must never dispatch as a global command.
    if (action.def?.category === "Navigation") continue;
    for (const chord of action.chords) {
      if (!matchesKeyChord(chord, event)) continue;
      const command = chord.key === "digit"
        ? resolved.commands.find((entry) => matchesKeyChord(entry.chord, event))
        : undefined;
      if (command) return { kind: "command", command };
      return {
        kind: "action",
        id: action.id,
        action,
        digit: chord.key === "digit" ? keyChordDigit(event) : null,
      };
    }
  }
  for (const command of resolved.commands) {
    if (matchesKeyChord(command.chord, event)) return { kind: "command", command };
  }
  return null;
}

/**
 * The built-in action already on a chord, on this host, other than `exceptId`:
 * one whose chord fires on the same keypress, a digit under the layout
 * switcher's 1-9 included. Capture refuses such a chord, so a new binding never
 * leaves a core key (the command bar, close pane, quit) dead. Null when no
 * built-in action has it; a plugin shortcut or a bound command does not count.
 * A command may take one digit of the 1-9 family (`Alt+1`): it wins that key
 * (matchKeybinding), and the other eight still switch layouts. Any binding may
 * take a chord only the terminal adds by default (`Alt+G`): the action keeps
 * its own (`Ctrl+Shift+G`), and the binding wins that key (`resolveKeybindings`).
 */
export function coreActionOnChord(
  resolved: ResolvedKeybindings,
  chord: KeyChord,
  exceptId?: string,
  { command = false }: { command?: boolean } = {},
): ResolvedKeybindingAction | null {
  return resolved.actions.find((action) => action.def && action.id !== exceptId
    && action.chords.some((existing) => (keyChordsOverlap(existing, chord) && !isTerminalOnlyDefault(action, existing))
      || (!command && existing.key === "digit" && /^[1-9]$/.test(chord.key) && keyChordsOverlap({ ...existing, key: chord.key }, chord))))
    ?? null;
}

export function matchesKeybindingAction(resolved: ResolvedKeybindings, id: string, event: KeyChordEventLike): boolean {
  const action = resolved.actionsById.get(id);
  return !!action && action.chords.some((chord) => matchesKeyChord(chord, event));
}

export function isPaneKeybindingAction(id: string): boolean {
  return isCoreKeybindingActionId(id) && PANE_ACTION_IDS.has(id);
}

/**
 * Chords for one plugin shortcut, honouring an override, for a handler that
 * reads the live registry instead of a resolved table.
 */
export function resolvePluginShortcutChords(config: KeybindingsConfig | undefined, shortcut: KeyboardShortcut): KeyChord[] {
  const override = parseChordList(config?.actions?.[pluginShortcutActionId(shortcut.id)], shortcut.id, []);
  return override ?? [pluginShortcutDefaultChord(shortcut)];
}

export function describeKeybindingIssue(issue: KeybindingIssue): string {
  switch (issue.kind) {
    case "invalid-chord":
      return `"${issue.text}" is not a key chord (${issue.target}).`;
    case "unknown-action":
      return `"${issue.actionId}" is not a keybinding action.`;
    case "unbound-navigation":
      return `No keys bound for ${issue.actionId}. Bind a key or restore the defaults.`;
    case "typing-chord":
      return `"${issue.text}" would fire while typing; command bindings need Ctrl, Cmd, Alt or a function key.`;
    case "conflict":
      return `${serializeKeyChord(issue.chord)} is bound to ${issue.targets.join(" and ")}.`;
  }
}
