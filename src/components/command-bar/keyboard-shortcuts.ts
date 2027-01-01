import { useShortcut, type KeyEventLike } from "../../react/input";
import { matchesKeyChord, useKeybindings, type ResolvedKeybindings } from "../../app/keybindings";
import { useDialogState } from "../../ui/dialog";
import {
  consumeShortcutEvent,
  cutAtCaret,
  handlePickerRouteShortcut,
  handleRouteBackShortcut,
  handleThemePickerShortcut,
  isCommitShortcut,
  commandBarListStep,
  isPlainTab,
  resolveListJump,
  type RefLike,
} from "./keyboard-handlers";
import type { TakesPress } from "./list/fresh-press";
import type { ListJump, ListScreenState } from "./list/model";
import { commandBarPromptBlurred, commandBarPromptCaret, placeCommandBarPromptCaret } from "./panel/prompt-binding";
import type { ThemePickerHandle } from "./theme-picker";
import type { CommandBarRoute } from "./workflow/types";

interface CommandBarKeyboardShortcutArgs {
  acceptRootShortcutTab: () => boolean;
  acceptSelectedShortcutTab: () => boolean;
  activateListSelection: (options?: { secondary?: boolean }) => void;
  currentRoute: CommandBarRoute | null;
  dismissCommandBar: () => void;
  jumpListSelection: (target: ListJump) => void;
  moveListSelection: (delta: number) => void;
  popRoute: () => void;
  /** Clears an AI assist request; returns true when Esc was spent on it. */
  resetAssist: () => boolean;
  rootModeKind: string;
  setActiveListQuery: (query: string) => void;
  takesPress: TakesPress;
  themePickerActive: boolean;
  themePickerRef: RefLike<ThemePickerHandle | null>;
  visibleListStateRef: RefLike<ListScreenState | null>;
}

/** Whether the key that opens ticker search should close the bar instead. */
function isTickerSearchToggle(event: KeyEventLike, keybindings: ResolvedKeybindings): boolean {
  const chords = keybindings.actionsById.get("ticker-search")?.chords ?? [];
  return chords.some((chord) => (
    (chord.key === "`" || chord.ctrl || chord.cmd || chord.primary || chord.alt || /^f\d+$/.test(chord.key))
    && matchesKeyChord(chord, event)
  ));
}

export function useCommandBarKeyboardShortcuts({
  acceptRootShortcutTab,
  acceptSelectedShortcutTab,
  activateListSelection,
  currentRoute,
  dismissCommandBar,
  jumpListSelection,
  moveListSelection,
  popRoute,
  resetAssist,
  rootModeKind,
  setActiveListQuery,
  takesPress,
  themePickerActive,
  themePickerRef,
  visibleListStateRef,
}: CommandBarKeyboardShortcutArgs): void {
  const keybindings = useKeybindings();
  // The bar sits under every dialog; one opened over it (a form, a sign-in) gets the keyboard.
  const dialogOpen = useDialogState((state) => state.isOpen);
  useShortcut((event) => {
    if (event.name === "escape" || isTickerSearchToggle(event, keybindings)) {
      event.stopPropagation();
      event.preventDefault();
      // Esc first backs out of an AI answer, leaving the query and bar intact.
      if (event.name === "escape" && !currentRoute && resetAssist()) return;
      dismissCommandBar();
      return;
    }

    if (!currentRoute && commandBarPromptBlurred() && (isCommitShortcut(event) || isPlainTab(event))) return;

    if (isCommitShortcut(event)) {
      const listState = visibleListStateRef.current;
      if (!takesPress(event, listState?.results[listState.selectedIdx])) {
        consumeShortcutEvent(event);
        return;
      }
    }

    // Every screen of the bar types into the header prompt and picks from a
    // list under it.
    const jump = resolveListJump(event);
    if (jump) {
      consumeShortcutEvent(event);
      if (themePickerActive) themePickerRef.current?.jump(jump);
      else jumpListSelection(jump);
      return;
    }
    // The query input keeps the keyboard: Tab completes a command prefix on
    // the root and walks the list on nested screens, but never moves focus
    // out of the bar.
    if (isPlainTab(event)) {
      consumeShortcutEvent(event);
      if (currentRoute) {
        moveListSelection(event.shift ? -1 : 1);
      } else if (visibleListStateRef.current && !acceptRootShortcutTab()) {
        acceptSelectedShortcutTab();
      }
      return;
    }

    if (handleRouteBackShortcut({ currentRoute, event, popRoute })) {
      return;
    }

    const listStep = commandBarListStep(event, keybindings);
    if (handlePickerRouteShortcut({
      activateListSelection,
      currentRoute,
      event,
      listStep,
      moveListSelection,
    })) {
      return;
    }

    if (handleThemePickerShortcut({
      event,
      listStep,
      themePickerActive,
      themePickerRef,
    })) {
      return;
    }

    const activeListState = visibleListStateRef.current;
    if (!activeListState) return;
    if (activeListState.targetNotice && event.ctrl && event.name === "r" && !event.alt && !event.shift) {
      consumeShortcutEvent(event);
      if (!event.repeat) activeListState.targetNotice.retry?.();
      return;
    }

    if (listStep) {
      consumeShortcutEvent(event);
      moveListSelection(listStep);
      return;
    }

    // The shell's line keys, at the caret as in every other field: the
    // browser would close its tab on Ctrl+W and show the source on Ctrl+U.
    const extent = (event.meta && event.name === "backspace") || (event.ctrl && event.name === "u") ? "line-start"
      : (event.ctrl && event.name === "w") || (event.meta && (event.name === "h" || event.name === "u")) ? "word-start"
        : event.meta && event.name === "delete" ? "line-end" : null;
    if (extent) {
      consumeShortcutEvent(event);
      const { query } = activeListState;
      const cut = cutAtCaret(query, commandBarPromptCaret() ?? query.length, extent);
      if (cut.query === query) return;
      placeCommandBarPromptCaret(cut.query, cut.caret);
      setActiveListQuery(cut.query);
      return;
    }

    if (isCommitShortcut(event)) {
      consumeShortcutEvent(event);
      if (event.shift) {
        activateListSelection({ secondary: true });
        return;
      }
      activateListSelection();
    }
  }, { phase: "before", allowEditable: true, enabled: !dialogOpen });
}
