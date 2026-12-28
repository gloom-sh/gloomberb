import { useCallback, useEffect, useState, type RefObject } from "react";
import { Box, Input, Text, useUiCapabilities, type InputRenderable } from "../ui";
import { placeInputCaret } from "../ui/host";
import { colors, placeholderText } from "../theme/colors";
import { displayWidth } from "../utils/format";
import { sentenceStart } from "./ui/header-case";
import { Icon } from "./ui/icon";
import { useAppInputCapture } from "../state/app/input-capture";
import { useFocusOwningPane } from "../state/app/context";
import { useShortcut } from "../react/input";
import { matchesNavigationKey, useKeybindings } from "../app/keybindings";
import { isPlainArrowDown, isPlainArrowUp, stopSearchFocusNavigation, type SearchFocusNavigationEvent } from "../utils/search-focus-navigation";

export function useSearchFocusUp() {
  const bindings = useKeybindings();
  return useCallback((event: SearchFocusNavigationEvent) => (
    matchesNavigationKey(bindings, "up", event, { defaultMatches: isPlainArrowUp(event) })
  ), [bindings]);
}

/** Moves focus from a table's first row back to its search field, delegating other keys to `fallback`. */
export function useSearchUpRootKeyDown<
  TEvent extends SearchFocusNavigationEvent,
  TContext extends { selectedIndex: number },
>(
  focusSearch: () => void,
  fallback?: (event: TEvent, context: TContext) => boolean,
) {
  const isSearchUp = useSearchFocusUp();
  return useCallback((event: TEvent, context: TContext) => {
    if (context.selectedIndex <= 0 && isSearchUp(event)) {
      stopSearchFocusNavigation(event);
      focusSearch();
      return true;
    }
    return fallback ? fallback(event, context) : false;
  }, [isSearchUp, focusSearch, fallback]);
}

export function InputSearchBar({
  value,
  focused,
  active,
  width,
  focusToken,
  inputRef,
  placeholder,
  debounceMs,
  glyph = "/",
  appearance = "strip",
  normalizeValue = identity,
  onNavigateDown,
  onFocus,
  onBlur,
  onQueryChange,
  onSubmit,
  onStep,
}: {
  value: string;
  focused: boolean;
  active: boolean;
  width: number | "100%";
  focusToken: number;
  inputRef: RefObject<InputRenderable | null>;
  /** Longest first: a field too narrow for one shows the next that fits. */
  placeholder: string | readonly string[];
  debounceMs: number;
  /** Leading marker; override when a pane shows more than one field. */
  glyph?: string;
  /** `plain` drops the strip background and glyph for a host that draws its own field (QueryBar). */
  appearance?: "strip" | "plain";
  normalizeValue?: (value: string) => string;
  onNavigateDown?: () => void;
  onFocus: () => void;
  onBlur: () => void;
  onQueryChange: (query: string) => void;
  /** Enter: called after the value is committed through `onQueryChange`. */
  onSubmit?: (query: string) => void;
  /**
   * Enter and Shift+Enter step forward and back through what the query found,
   * as a find in a document does; the field keeps the keyboard. Replaces
   * `onSubmit`.
   */
  onStep?: (direction: 1 | -1) => void;
}) {
  const [draft, setDraft] = useState(value);
  const { nativePaneChrome } = useUiCapabilities();
  const focusOwningPane = useFocusOwningPane();
  // Desktop and web: a field standing on its own (a plugin's table search) reads as the
  // query bar's search segment: the band, the pane's inset, the hairline under it.
  const band = nativePaneChrome === true && appearance === "strip";
  useAppInputCapture(focused && active);
  const bindings = useKeybindings();

  useShortcut((event) => {
    if (!onNavigateDown || !matchesNavigationKey(bindings, "down", { ...event, targetEditable: true }, {
      allowEditable: true, defaultMatches: isPlainArrowDown(event),
    })) return;
    stopSearchFocusNavigation(event);
    onNavigateDown();
  }, {
    allowEditable: true,
    enabled: focused && active && !!onNavigateDown,
    phase: "before",
  });

  // A focused input consumes every key, so Escape has to be intercepted before
  // it reaches the field. Without this there is no way back out of a search.
  useShortcut((event) => {
    if (event.name !== "escape") return;
    stopSearchFocusNavigation(event);
    setDraft("");
    onQueryChange("");
    onBlur();
  }, {
    allowEditable: true,
    enabled: focused && active,
    phase: "before",
  });

  // A filter typed and left in place is the first thing Esc takes back: one Esc clears it, the next closes the
  // pane as one would have, and the list keeps its scroll meanwhile. After the pane's own keys (a menu open in
  // it closes first), before a floating window takes a lone Esc as its own.
  useShortcut((event) => {
    if (event.name !== "escape" && event.name !== "esc") return;
    stopSearchFocusNavigation(event);
    setDraft("");
    onQueryChange("");
  }, {
    enabled: focused && !active && value.trim() !== "",
    phase: "after",
  });

  useEffect(() => {
    setDraft(value);
  }, [value]);

  useEffect(() => {
    if (focused && active) inputRef.current?.focus?.();
  }, [active, focused, focusToken, inputRef]);

  // The terminal's field scrolls to its cursor.
  const editing = focused && active;
  const terminal = nativePaneChrome !== true;
  useEffect(() => {
    const input = inputRef.current;
    if (!terminal || !input) return;
    // The terminal counts display cells, including both cells of a wide character.
    const end = editing ? (input.editBuffer.getEOL?.().offset ?? displayWidth(input.editBuffer.getText())) : 0;
    placeInputCaret(input, end);
  }, [editing, inputRef, terminal, editing ? null : value]);

  useEffect(() => {
    if (normalizeValue(draft) === normalizeValue(value)) return;
    const timer = setTimeout(() => {
      onQueryChange(draft);
    }, debounceMs);
    return () => clearTimeout(timer);
  }, [debounceMs, draft, normalizeValue, onQueryChange, value]);

  const commitNow = useCallback((nextValue: string) => {
    onQueryChange(nextValue);
    onSubmit?.(nextValue);
    onBlur();
  }, [onBlur, onQueryChange, onSubmit]);

  const step = useCallback((event: { name?: string; shift?: boolean; preventDefault?: () => void; stopPropagation?: () => void }) => {
    if (!onStep || event.name !== "return") return;
    event.preventDefault?.();
    event.stopPropagation?.();
    if (normalizeValue(draft) !== normalizeValue(value)) onQueryChange(draft);
    onStep(event.shift ? -1 : 1);
  }, [draft, normalizeValue, onQueryChange, onStep, value]);

  return (
    <Box
      height={1}
      width={width}
      flexDirection="row"
      backgroundColor={appearance === "plain" || band ? undefined : colors.panel}
      data-gloom-role={band ? "search-strip" : undefined}
      data-active={band && active ? "true" : undefined}
      style={band ? SEARCH_STRIP_STYLE : undefined}
      onMouseDown={(event: any) => {
        event.preventDefault?.();
        event.stopPropagation?.();
        focusOwningPane();
        onFocus();
        inputRef.current?.focus?.();
      }}
    >
      {/* The band's search is the query bar's: the search icon, the accent while typing; a labelled strip keeps its label. */}
      {band && glyph === "/"
        ? <Box alignItems="center" style={SEARCH_ICON_STYLE}><Icon name="search" size={11} color={active ? colors.borderFocused : colors.textMuted} /></Box>
        : appearance === "strip" && <Text fg={band ? colors.textMuted : active ? colors.textBright : colors.textDim}>{glyph}</Text>}
      {appearance === "strip" && !(band && glyph === "/") && <Box width={1} />}
      <Input
        ref={inputRef}
        value={draft}
        focused={focused && active}
        placeholder={fittedPlaceholder(placeholder, typeof width === "number" ? width - (appearance === "strip" ? displayWidth(glyph) + 1 : 0) : null)}
        placeholderColor={placeholderText()}
        textColor={colors.text}
        focusedTextColor={colors.text}
        backgroundColor={appearance === "plain" || band ? "transparent" : colors.panel}
        focusedBackgroundColor={appearance === "plain" || band ? "transparent" : colors.panel}
        cursorColor={colors.textBright}
        // The terminal's field keeps a fifth of its width clear after the cursor by default, so a value as wide as
        // its field lost its first cells while typed in; it scrolls only once the cursor reaches an edge.
        {...(terminal ? { scrollMargin: 0 } : {})}
        flexGrow={1}
        onFocus={onFocus}
        onBlur={onBlur}
        onInput={setDraft}
        onChange={setDraft}
        onSubmit={commitNow}
        {...(onStep ? { onKeyDown: step } : {})}
      />
    </Box>
  );
}

/** The first placeholder that fits `room` cells (all of them when the field has no fixed width), else the last. */
function fittedPlaceholder(placeholder: string | readonly string[], room: number | null): string {
  if (typeof placeholder === "string") return sentenceStart(placeholder);
  return sentenceStart(placeholder.find((text) => room === null || displayWidth(text) <= room) ?? placeholder.at(-1) ?? "");
}

const SEARCH_ICON_STYLE = { marginRight: "var(--gloom-space-xs)" } as const;

const SEARCH_STRIP_STYLE = {
  paddingInline: "var(--gloom-inset)",
  background: "var(--gloom-band)",
  boxShadow: "inset 0 -1px 0 var(--gloom-hairline)",
  boxSizing: "border-box",
  cursor: "text",
} as const;

function identity(value: string): string {
  return value;
}
