import { expect, test } from "bun:test";
import { itemNavigationStep, matchesNavigationKey, navigationKeyLabel, navigationPairLabel, rowMoveKey, rowMoveStep } from "./navigation";
import { coreActionOnChord, matchKeybinding, resolveKeybindings } from "./resolve";
import { advertisedChord } from "./labels";
import { legacyTerminalSends } from "./terminal-keys";
import { keyChordFromEvent, parseKeyChord, serializeKeyChord } from "./chord";
import { applyKeybindingCliSet } from "../../cli/commands/keybindings";
import { createDefaultConfig } from "../../types/config";
import { listCursorMove } from "../../components/ui/list-view";
import { pageCursorTarget } from "../../components/ui/page-cursor";
import { directionFromWindowEditKey } from "../../components/layout/window-edit/mode";
import { positionsEscape, positionsSkipKey } from "../../components/onboarding/onboarding-keyboard";

const bindings = resolveKeybindings({ actions: {
  "navigate-left": ["C", "Left"], "navigate-right": "T",
  "navigate-up": "é", "navigate-down": "è",
} });

test("navigation overrides replace defaults, stay local and preserve explicit arrows", () => {
  expect(bindings.issues).toEqual([]);
  expect(matchesNavigationKey(bindings, "left", { name: "c" })).toBe(true);
  expect(matchesNavigationKey(bindings, "left", { name: "h" })).toBe(false);
  expect(matchesNavigationKey(bindings, "left", { name: "left" })).toBe(true);
  expect(matchesNavigationKey(bindings, "right", { name: "right" })).toBe(false);
  expect(matchKeybinding(bindings, { name: "c" })).toBeNull();
  expect(matchesNavigationKey(resolveKeybindings({ actions: { "navigate-left": null } }), "left", { name: "left" })).toBe(false);
  expect(directionFromWindowEditKey({ name: "c", shift: true }, bindings)).toBe("left");
  expect(directionFromWindowEditKey({ name: "h" }, bindings)).toBeNull();
});

test("the move-row keys move a row, the letters alone move the cursor, and neither acts in a field", async () => {
  const { parseKeypress } = await import("@opentui/core");
  const { toKeyEventLike } = await import("../../renderers/opentui/host");
  const { toKeyEventLike: toDesktopKeyEvent } = await import("../../renderers/dom/input-host");
  const defaults = resolveKeybindings(undefined);
  // Shift+K as a legacy terminal, the kitty protocol and the desktop's web view send it; held, it repeats.
  const shiftK = [
    toKeyEventLike(parseKeypress("K", { useKittyKeyboard: false })!),
    toKeyEventLike(parseKeypress("\x1b[107:75;2u", { useKittyKeyboard: true })!),
    toDesktopKeyEvent({ key: "K", code: "KeyK", shiftKey: true, repeat: true } as KeyboardEvent),
  ];
  for (const event of shiftK) {
    expect(rowMoveStep(defaults, event)).toBe(-1);
    expect(matchesNavigationKey(defaults, "up", event)).toBe(false);
    expect(rowMoveStep(defaults, { ...event, targetEditable: true })).toBe(0);
  }
  expect(rowMoveStep(defaults, { name: "j", shift: true })).toBe(1);
  expect(rowMoveStep(defaults, { name: "k" })).toBe(0);
  expect(matchesNavigationKey(defaults, "up", { name: "k" })).toBe(true);

  const rebound = resolveKeybindings({ actions: { "move-row-up": "Alt+U", "move-row-down": null } });
  expect([rowMoveKey(rebound, "up"), rowMoveKey(rebound, "down")]).toEqual(["Alt+U", undefined]);
  expect(rowMoveStep(rebound, { name: "u", alt: true })).toBe(-1);
  expect(rowMoveStep(rebound, { name: "u", alt: true, targetEditable: true })).toBe(0);
  expect([rowMoveStep(rebound, { name: "k", shift: true }), rowMoveStep(rebound, { name: "j", shift: true })]).toEqual([0, 0]);
});

test("list navigation honours non-US letters and leaves text and editing in a field", () => {
  const rows = [{}, { disabled: true }, {}];
  expect(listCursorMove({ name: "è" }, 2, bindings)?.(rows, 0)).toBe(2);
  expect(listCursorMove({ name: "é" }, 2, bindings)?.(rows, 2)).toBe(0);
  expect(listCursorMove({ name: "j" }, 2, bindings)).toBeNull();
  expect(listCursorMove({ name: "è", targetEditable: true }, 2, bindings)).toBeNull();
  const defaults = resolveKeybindings(undefined);
  expect(listCursorMove({ name: "down", targetEditable: true }, 2, defaults)?.(rows, 0)).toBe(2);
  expect(matchesNavigationKey(defaults, "left", { name: "left", targetEditable: true })).toBe(false);
});

test("a page moves by the rows the screen shows, headers and disabled rows among them, and never past one it did not show", () => {
  const header = { disabled: true };
  // A header every third row: a page of 4 screen rows is 4 rows, not 4 selectable ones.
  const rows = [header, {}, {}, header, {}, {}, header, {}, {}, header, {}, {}];
  const defaults = resolveKeybindings(undefined);
  const pageDown = listCursorMove({ name: "pagedown" }, 4, defaults)!;
  const pageUp = listCursorMove({ name: "pageup" }, 4, defaults)!;
  expect(pageDown(rows, 1)).toBe(5);
  expect(pageDown(rows, 5)).toBe(8);
  expect(pageDown(rows, 8)).toBe(11);
  expect(pageDown(rows, 11)).toBe(11);
  expect(pageUp(rows, 11)).toBe(7);
  expect(pageUp(rows, 2)).toBe(1);
  // Where every row a page reaches is a header, the next selectable row past it.
  expect(pageCursorTarget((index) => index === 0 || index === 9, 10, 0, 1, 3)).toBe(9);
  expect(pageCursorTarget(() => false, 10, 4, -1, 3)).toBe(4);
});

test("window mode keeps arrows and acceleration over an editable target without taking letters", () => {
  expect(directionFromWindowEditKey({ name: "left", targetEditable: true })).toBe("left");
  expect(directionFromWindowEditKey({ name: "up", shift: true, targetEditable: true })).toBe("up");
  expect(directionFromWindowEditKey({ name: "h", targetEditable: true })).toBeNull();
  expect(directionFromWindowEditKey({ name: "c", targetEditable: true }, bindings)).toBeNull();
});

test("navigation conflicts are rejected in the CLI and hand-edited collisions keep global precedence", () => {
  const config = createDefaultConfig(":memory:");
  expect(applyKeybindingCliSet(config, "keybindings.actions.navigate-right", "R")).toMatchObject({ ok: false });
  expect(applyKeybindingCliSet(config, "keybindings.actions.navigate-right", "T Right")).toMatchObject({ ok: true });
  expect(coreActionOnChord(bindings, parseKeyChord("C")!)?.id).toBe("navigate-left");
  const conflict = resolveKeybindings({ actions: { "navigate-right": "R" } });
  expect(conflict.issues).toContainEqual(expect.objectContaining({ kind: "conflict", targets: ["refresh-ticker", "navigate-right"] }));
  expect(matchesNavigationKey(conflict, "right", { name: "r" })).toBe(false);
  expect(matchKeybinding(conflict, { name: "r" })).toMatchObject({ id: "refresh-ticker" });
});

test("only an explicit layout binding accepts shifted Bépo digits decoded from the terminal protocol", async () => {
  const { parseKeypress } = await import("@opentui/core");
  const { toKeyEventLike } = await import("../../renderers/opentui/host");
  const defaults = resolveKeybindings(undefined, { host: "terminal" });
  const shifted = resolveKeybindings({ actions: { "switch-layout": ["CmdOrCtrl+Shift+Digit", "Alt+Shift+Digit"] } });
  // Unshifted double quote, shifted 1, and Ctrl+Shift in kitty's encoding.
  const parsed = parseKeypress("\x1b[34:49;6u", { useKittyKeyboard: true })!;
  expect(parsed).toMatchObject({ name: '"', sequence: "1", ctrl: true, shift: true });
  expect(matchKeybinding(defaults, toKeyEventLike(parsed))).toBeNull();
  expect(matchKeybinding(shifted, toKeyEventLike(parsed))).toMatchObject({ id: "switch-layout", digit: 1 });
  const alt = parseKeypress("\x1b[34:49;4u", { useKittyKeyboard: true })!;
  expect(matchKeybinding(defaults, toKeyEventLike(alt))).toBeNull();
  expect(matchKeybinding(shifted, toKeyEventLike(alt))).toMatchObject({ id: "switch-layout", digit: 1 });
  expect(matchKeybinding(defaults, { name: "1", meta: true, shift: true })).toBeNull();
});

test("the three punctuation pairs have distinct defaults on desktop and legacy terminals", async () => {
  const { parseKeypress } = await import("@opentui/core");
  const { toKeyEventLike } = await import("../../renderers/opentui/host");
  const pairs = [
    ["prev-view", "{", "Ctrl+Alt+PageUp", "\x1b[5;7~"],
    ["next-view", "}", "Ctrl+Alt+PageDown", "\x1b[6;7~"],
    ["prev-subview", "(", "Alt+PageUp", "\x1b[5;3~"],
    ["next-subview", ")", "Alt+PageDown", "\x1b[6;3~"],
    ["prev-item", "[", "Alt+Up", "\x1b[1;3A"],
    ["next-item", "]", "Alt+Down", "\x1b[1;3B"],
  ] as const;
  for (const host of ["terminal", "desktop"] as const) {
    const defaults = resolveKeybindings(undefined, { host });
    expect(defaults.issues).toEqual([]);
    for (const [action, symbol, alternate, raw] of pairs) {
      // Hints name the first key only; the alternate still works below.
      expect(navigationKeyLabel(defaults, action)).toBe(symbol);
      expect(defaults.actionsById.get(`navigate-${action}`)!.chords.map(serializeKeyChord)).toEqual([symbol, alternate]);
      for (const sequence of [symbol, raw]) {
        const event = toKeyEventLike(parseKeypress(sequence, { useKittyKeyboard: false })!);
        expect(matchKeybinding(defaults, event)).toBeNull();
        expect(pairs.filter(([candidate]) => matchesNavigationKey(defaults, candidate, event)).map(([id]) => id)).toEqual([action]);
        expect(matchesNavigationKey(defaults, action, { ...event, targetEditable: true })).toBe(false);
      }
    }
    expect(["view", "subview", "item"].map((kind) => navigationPairLabel(defaults, kind as "view"))).toEqual(["{}", "()", "[]"]);
  }
});

test("pane navigation uses the produced character, not the DOM position or Kitty base key", async () => {
  const { toKeyEventLike } = await import("../../renderers/dom/input-host");
  const { parseKeypress } = await import("@opentui/core");
  const { toKeyEventLike: toTerminalKeyEvent } = await import("../../renderers/opentui/host");
  const defaults = resolveKeybindings(undefined);
  const bracket = toKeyEventLike({ key: "[", code: "Digit8", ctrlKey: true, altKey: true,
    getModifierState: (modifier: string) => modifier === "AltGraph" } as KeyboardEvent);
  const umlaut = toKeyEventLike({ key: "ü", code: "BracketLeft" } as KeyboardEvent);
  expect(itemNavigationStep(defaults, bracket)).toBe(-1);
  expect(itemNavigationStep(defaults, { ...bracket, targetEditable: true })).toBe(0);
  expect(itemNavigationStep(defaults, umlaut)).toBe(0);

  const cases = [
    ["56:91", "[", "prev-item"],
    ["57:93", "]", "next-item"],
    ["91:123", "{", "prev-view"],
    ["93:125", "}", "next-view"],
    ["57:40", "(", "prev-subview"],
    ["48:41", ")", "next-subview"],
  ] as const;
  for (const [encoded, symbol, action] of [...cases, ["41:176", "°", null] as const]) {
    const event = toTerminalKeyEvent(parseKeypress(`\x1b[${encoded};2u`, { useKittyKeyboard: true })!);
    expect(event.sequence).toBe(symbol);
    expect(cases.filter(([, , candidate]) => matchesNavigationKey(defaults, candidate, event)).map(([, , id]) => id))
      .toEqual(action ? [action] : []);
    if (action) expect(serializeKeyChord(keyChordFromEvent(event, "ctrl")!)).toBe(symbol);
  }
});

test("a pane-item rebind replaces the old shortcuts and updates the hint for both directions", () => {
  const rebound = resolveKeybindings({ actions: { "navigate-prev-item": "Alt+Home", "navigate-next-item": null } });
  expect(itemNavigationStep(rebound, { name: "home", alt: true })).toBe(-1);
  expect(itemNavigationStep(rebound, { name: "[" })).toBe(0);
  expect(itemNavigationStep(rebound, { name: "down", alt: true })).toBe(0);
  expect(navigationPairLabel(rebound, "item")).toBe("Alt+Home");
});

test("a terminal that sends Control+Shift as Control alone (tmux) is told, and takes, each Ctrl+Shift action's Alt letter", () => {
  const terminal = resolveKeybindings(undefined, { host: "terminal" });
  for (const [id, letter] of [["tidy-windows", "g"], ["pane-fullscreen", "f"], ["window-move-mode", "m"], ["layout-redo", "z"]] as const) {
    expect(advertisedChord(terminal, id, "terminal")).toMatchObject({ key: letter, shift: true, primary: true });
    const sendable = advertisedChord(terminal, id, "terminal", { legacyTerminal: true })!;
    expect(sendable).toMatchObject({ key: letter, alt: true, shift: false, ctrl: false, primary: false });
    expect(legacyTerminalSends(sendable)).toBe(true);
    expect(matchKeybinding(terminal, { name: letter, alt: true })).toMatchObject({ id });
  }
  // A key the user bound keeps it: a command or another action's own keys win the terminal's Alt letter, unreported,
  // the action keeps its Ctrl+Shift chord, and a command may be captured on one.
  const bound = resolveKeybindings({ commands: { "Alt+G": "ECO US" }, actions: { "pane-close": ["Alt+F"] } }, { host: "terminal" });
  expect(matchKeybinding(bound, { name: "g", alt: true })).toMatchObject({ kind: "command" });
  expect(matchKeybinding(bound, { name: "f", alt: true })).toMatchObject({ id: "pane-close" });
  expect(bound.issues.filter((issue) => issue.kind === "conflict")).toEqual([]);
  expect(bound.actionsById.get("tidy-windows")!.chords.map(serializeKeyChord)).toEqual(["CmdOrCtrl+Shift+G"]);
  expect(matchKeybinding(bound, { name: "m", alt: true })).toMatchObject({ id: "window-move-mode" });
  expect(coreActionOnChord(terminal, parseKeyChord("Alt+M")!, undefined, { command: true })).toBeNull();
  expect(legacyTerminalSends(parseKeyChord("CmdOrCtrl+Shift+G")!)).toBe(false);
  expect(legacyTerminalSends(parseKeyChord("Ctrl+PageDown")!)).toBe(true);
  // Every terminal action on a Control+Shift chord has one a legacy terminal sends.
  for (const action of terminal.actionsById.values()) {
    if (action.chords.some((chord) => chord.shift && (chord.ctrl || chord.primary) && /^[a-z]$/.test(chord.key))) {
      expect(action.chords.some((chord) => legacyTerminalSends(chord)), action.id).toBe(true);
    }
  }
});

// The first run's portfolio step showed Esc on Skip while Esc, with a ticker typed, only left the Ticker field.
test("Esc on setup's portfolio step presses Skip wherever Skip shows Esc, and a letter shows only outside the field", () => {
  for (const rerun of [false, true]) for (const desktop of [false, true]) for (const editingField of [false, true]) {
    const label = JSON.stringify({ rerun, desktop, editingField });
    const shown = positionsSkipKey({ editingField, rerun, desktop });
    const escape = positionsEscape({ editingField, positionCount: 0, rerun, submitting: false });
    if (shown === "Esc") expect(escape, label).toBe("skip");
    if (shown && shown !== "Esc") expect(editingField, label).toBe(false);
    // The first run, holding nothing, skips from the field too; a run from Settings leaves the field, then setup.
    expect(escape, label).toBe(rerun ? editingField ? "leave-field" : "leave-setup" : "skip");
  }
  // While a typed ticker is looked up Skip is disabled, so Esc only leaves the field; holding a position, it leaves
  // the field and then setup.
  expect(positionsEscape({ editingField: true, positionCount: 0, rerun: false, submitting: true })).toBe("leave-field");
  expect(positionsEscape({ editingField: true, positionCount: 1, rerun: false, submitting: false })).toBe("leave-field");
  expect(positionsEscape({ editingField: false, positionCount: 1, rerun: false, submitting: false })).toBe("leave-setup");
});
