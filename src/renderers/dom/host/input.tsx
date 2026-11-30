/** @jsxImportSource react */
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  type ClipboardEvent,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  type RefObject,
} from "react";
import { editableTextContextMenuItems } from "../../../ui/context-menu";
import { useRendererHost, useUiCapabilities, type InputRenderable, type TextareaRenderable } from "../../../ui/host";
import { toKeyEventLike } from "../input-host";
import { isImeComposing } from "../key-event";
import { cellHeight, cellWidth, cleanDomProps, commonStyle } from "./style";
import { joinPastedLines } from "../../../utils/pasted-lines";

function textInputStyle(props: Record<string, unknown>, multiline: boolean): CSSProperties {
  const focused = props.focused === true;
  const textColor = focused && typeof props.focusedTextColor === "string"
    ? props.focusedTextColor
    : props.textColor;
  const backgroundColor = focused && typeof props.focusedBackgroundColor === "string"
    ? props.focusedBackgroundColor
    : props.backgroundColor;
  const base = commonStyle(props);
  const overrides = props.style as CSSProperties | undefined;

  return {
    ...base,
    // Flush unless the caller insets the text. Longhands, never the `padding`
    // shorthand: React writes style keys in order, and a shorthand here landed
    // after a caller's `paddingLeft` and wiped it, so every bordered field's
    // text sat on its border.
    ...(overrides?.padding === undefined ? {
      paddingTop: base.paddingTop ?? 0,
      paddingRight: base.paddingRight ?? 0,
      paddingBottom: base.paddingBottom ?? 0,
      paddingLeft: base.paddingLeft ?? 0,
    } : {}),
    display: "block",
    resize: "none",
    border: "none",
    outline: "none",
    color: typeof textColor === "string" ? textColor : "var(--gloom-text)",
    backgroundColor: typeof backgroundColor === "string" ? backgroundColor : "transparent",
    whiteSpace: multiline && props.wrapText ? "pre-wrap" : "pre",
    overflow: multiline ? "auto" : "hidden",
    width: cellWidth(props.width) ?? "100%",
    height: cellHeight(props.height) ?? (multiline ? "100%" : "var(--cell-h)"),
    margin: 0,
    caretColor: typeof props.cursorColor === "string" ? props.cursorColor : "auto",
    // The placeholder is drawn by styles.css from this variable: the role by
    // default, the same role lifted for a field on a surface of its own.
    ...(typeof props.placeholderColor === "string" ? { "--gloom-placeholder": props.placeholderColor } : {}),
    ...overrides,
  } as CSSProperties;
}

function getStringProp(props: Record<string, unknown>, key: string): string | undefined {
  const value = props[key];
  return typeof value === "string" ? value : undefined;
}

function callTextHandler(handler: unknown, value: string): void {
  if (typeof handler === "function") {
    (handler as (value: string) => void)(value);
  }
}

/**
 * A press on a field must focus it, even when the owner's controlled flag never
 * changed. Panes and charts consume their own mousedown, which suppresses the
 * default focus move, and a field that lost focus externally would otherwise
 * stay dead until its flag happened to toggle.
 */
function focusOnPress(element: HTMLInputElement | HTMLTextAreaElement | null): void {
  if (!element || document.activeElement === element) return;
  element.focus();
}

function applyDomCursorOffset(
  element: HTMLInputElement | HTMLTextAreaElement | null,
  offset: number,
) {
  // Placing a caret in a field nobody is typing in means nothing, and WebKit
  // hands the field the focus back when you try, which silently undoes a
  // release that happened a frame earlier.
  if (!element || document.activeElement !== element) return;
  const clampedOffset = Math.max(0, Math.min(offset, element.value.length));
  element.setSelectionRange(clampedOffset, clampedOffset);
}

function useEditableValue(props: Record<string, unknown>) {
  const controlledValue = getStringProp(props, "value");
  const [internalValue, setInternalValue] = useState(getStringProp(props, "initialValue") ?? "");
  const value = controlledValue ?? internalValue;
  const valueRef = useRef(value);
  valueRef.current = value;

  const controlled = controlledValue != null;
  const setValue = useCallback((nextValue: string) => {
    valueRef.current = nextValue;
    if (!controlled) setInternalValue(nextValue);
  }, [controlled]);

  return { value, controlledValue, valueRef, setValue };
}

/** Text the person typed into a field its owner controls, and the owner's value it was typed over. */
interface TypedText {
  text: string;
  over: string;
}

/**
 * What a field the owner controls shows: the owner's value, except while the
 * text just typed waits for its answer. An owner that hears of the edit a
 * render late (the command bar's prompt is fed from the bar beside it) renders
 * the field once more with its old value first, and writing that old text
 * into the field put the caret at its end: after Ctrl+A or Home, the first
 * character went in at the start and the rest at the end.
 */
function shownFieldValue(owner: string, typed: TypedText | null): string {
  return typed && typed.over === owner ? typed.text : owner;
}

function useLatestRef<T>(value: T): RefObject<T> {
  const ref = useRef(value);
  ref.current = value;
  return ref;
}

type WebVisualCursor = TextareaRenderable["visualCursor"];

/**
 * How many characters a line of the field holds before it wraps: its text
 * box over the advance of one character of its own font, as the browser lays
 * them out. A character is narrower than a terminal cell.
 */
function textareaColumnCount(props: Record<string, unknown>, element: HTMLTextAreaElement | null): number {
  if (typeof props.width === "number") return Math.max(1, Math.floor(props.width));
  if (!element) return 1;
  const style = element.ownerDocument.defaultView?.getComputedStyle(element);
  const inset = (parseFloat(style?.paddingLeft ?? "") || 0) + (parseFloat(style?.paddingRight ?? "") || 0);
  return Math.max(1, Math.floor((element.clientWidth - inset) / characterAdvance(element, style)));
}

const ADVANCES = new Map<string, number>();
/** One character's advance in the element's font, measured once per font. */
function characterAdvance(element: HTMLElement, style: CSSStyleDeclaration | undefined): number {
  const font = style?.font ?? "";
  const known = ADVANCES.get(font);
  if (known) return known;
  const context = element.ownerDocument.createElement("canvas").getContext?.("2d");
  let advance = 0;
  if (context && font) {
    context.font = font;
    advance = context.measureText("0000000000").width / 10;
  }
  // No canvas (a test DOM): a monospace character is about 0.6 of its font size.
  if (!(advance > 0)) advance = (parseFloat(style?.fontSize ?? "") || 12) * 0.6;
  ADVANCES.set(font, advance);
  return advance;
}

function wrappedLineCount(line: string, columns: number, wrap: boolean): number {
  if (!wrap) return 1;
  return Math.max(1, Math.ceil(line.length / columns));
}

function textareaMetrics(
  text: string,
  offset: number,
  columns: number,
  wrap: boolean,
): { virtualLineCount: number; visualCursor: WebVisualCursor } {
  const lines = text.split("\n");
  const clampedOffset = Math.max(0, Math.min(offset, text.length));
  let consumed = 0;
  let virtualLineCount = 0;
  let visualCursor: WebVisualCursor = {
    visualRow: 0,
    visualCol: 0,
    logicalRow: 0,
    logicalCol: 0,
    offset: clampedOffset,
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const lineStart = consumed;
    const lineEnd = lineStart + line.length;
    const lineVirtualRows = wrappedLineCount(line, columns, wrap);
    const cursorIsOnLine = clampedOffset <= lineEnd || index === lines.length - 1;

    if (cursorIsOnLine) {
      const logicalCol = Math.max(0, Math.min(clampedOffset - lineStart, line.length));
      const visualRowInLine = wrap
        ? Math.min(Math.floor(logicalCol / columns), lineVirtualRows - 1)
        : 0;
      visualCursor = {
        visualRow: virtualLineCount + visualRowInLine,
        visualCol: wrap ? logicalCol % columns : logicalCol,
        logicalRow: index,
        logicalCol,
        offset: clampedOffset,
      };
    }

    virtualLineCount += lineVirtualRows;
    consumed = lineEnd + 1;
    if (cursorIsOnLine) {
      for (let remaining = index + 1; remaining < lines.length; remaining += 1) {
        virtualLineCount += wrappedLineCount(lines[remaining] ?? "", columns, wrap);
      }
      break;
    }
  }

  return {
    virtualLineCount: Math.max(1, virtualLineCount),
    visualCursor,
  };
}

/**
 * Everything the single-line and multi-line fields share: the value, the
 * caret, focus that follows the `focused` flag both ways, DOM polling while
 * focused, submit and the context menu. Returns the element's props and the
 * base imperative handle; the textarea adds its line metrics on top.
 */
function useWebEditable<T extends HTMLInputElement | HTMLTextAreaElement>(
  props: Record<string, unknown>,
  multiline: boolean,
) {
  const renderer = useRendererHost();
  const { nativeContextMenu } = useUiCapabilities();
  const elementRef = useRef<T | null>(null);
  const propsRef = useLatestRef(props);
  const { value, controlledValue, valueRef, setValue } = useEditableValue(props);
  const controlledValueRef = useLatestRef(controlledValue);
  const [cursorOffset, setCursorOffset] = useState(value.length);
  const typedRef = useRef<TypedText | null>(null);
  const [, settleTyped] = useReducer((count: number) => count + 1, 0);
  // The owner answered the edit with a value of its own: that is the field's text now.
  useLayoutEffect(() => {
    if (typedRef.current && typedRef.current.over !== controlledValue) typedRef.current = null;
  }, [controlledValue]);
  const [domFocused, setDomFocused] = useState(false);
  // While an input method composes (pinyin, kana, hangul), the field holds
  // text the person has not chosen yet. Handing it to the owner re-renders the
  // field mid-composition, which commits each fragment as typed text, so the
  // field shows its own text until the composition ends.
  const composingRef = useRef(false);
  const [composingValue, setComposingValue] = useState<string | null>(null);
  const applyCursorOffset = (offset: number) => {
    setCursorOffset(offset);
    queueMicrotask(() => applyDomCursorOffset(elementRef.current, offset));
    globalThis.requestAnimationFrame?.(() => applyDomCursorOffset(elementRef.current, offset));
  };

  useEffect(() => {
    if (props.focused === true) {
      elementRef.current?.focus();
    } else if (props.focused === false && document.activeElement === elementRef.current) {
      elementRef.current?.blur();
    }
  }, [props.focused]);

  const handleValueChange = useCallback((nextValue: string) => {
    const owner = controlledValueRef.current;
    const typed = owner == null ? null : { text: nextValue, over: owner };
    typedRef.current = typed;
    setValue(nextValue);
    setCursorOffset(elementRef.current?.selectionStart ?? nextValue.length);
    callTextHandler(propsRef.current.onInput, nextValue);
    callTextHandler(propsRef.current.onChange, nextValue);
    callTextHandler(propsRef.current.onCursorChange, nextValue);
    if (!typed) return;
    // Once the owner has had the edit, its value counts again: one that kept
    // its old value refused the edit (a number field drops a letter), and
    // the field shows what the owner kept.
    queueMicrotask(() => {
      if (typedRef.current !== typed) return;
      typedRef.current = null;
      settleTyped();
    });
  }, [controlledValueRef, propsRef, setValue]);
  const syncElementValue = useCallback(() => {
    if (composingRef.current) return valueRef.current;
    const nextValue = elementRef.current?.value ?? valueRef.current;
    if (nextValue !== valueRef.current) handleValueChange(nextValue);
    return nextValue;
  }, [handleValueChange, valueRef]);

  const finishComposition = useCallback(() => {
    if (!composingRef.current) return false;
    composingRef.current = false;
    setComposingValue(null);
    return true;
  }, []);

  const discardComposition = useCallback(() => {
    if (finishComposition() && elementRef.current) elementRef.current.value = valueRef.current;
  }, [finishComposition, valueRef]);

  useLayoutEffect(() => {
    discardComposition();
  }, [discardComposition, value]);

  useLayoutEffect(() => {
    const element = elementRef.current;
    if (!element) return;
    const start = () => {
      composingRef.current = true;
      setComposingValue(element.value);
    };
    const end = () => {
      if (finishComposition()) syncElementValue();
    };
    element.addEventListener("compositionstart", start);
    element.addEventListener("compositionend", end);
    return () => {
      element.removeEventListener("compositionstart", start);
      element.removeEventListener("compositionend", end);
    };
  }, [finishComposition, syncElementValue]);

  const active = props.focused === true || domFocused;
  useEffect(() => {
    if (!active) return;
    let animationFrame: number | null = null;
    const syncDomValue = () => {
      const element = elementRef.current;
      if (element && element.ownerDocument.activeElement !== element) discardComposition();
      syncElementValue();
      animationFrame = globalThis.requestAnimationFrame?.(syncDomValue) ?? null;
    };
    animationFrame = globalThis.requestAnimationFrame?.(syncDomValue) ?? null;
    return () => {
      if (animationFrame !== null) globalThis.cancelAnimationFrame?.(animationFrame);
    };
  }, [active, discardComposition, syncElementValue]);

  const handleDomInput = (event: FormEvent<T>) => {
    if (composingRef.current) {
      const native = event.nativeEvent as InputEvent;
      if (native.type !== "input" || native.isComposing !== false || native.inputType === "insertCompositionText") {
        setComposingValue(event.currentTarget.value);
        return;
      }
      finishComposition();
    }
    syncElementValue();
  };

  const handleKeyDown = (event: KeyboardEvent<T>) => {
    if (isImeComposing(event.nativeEvent) || composingRef.current) return;
    const keyEvent = toKeyEventLike(event.nativeEvent);
    if (typeof propsRef.current.onKeyDown === "function") propsRef.current.onKeyDown(keyEvent);
    if (keyEvent.defaultPrevented) return;
    if (!multiline && (event.key === "Escape" || event.key === "Esc") && typeof propsRef.current.onEscape === "function") {
      event.preventDefault();
      event.stopPropagation();
      (propsRef.current.onEscape as () => void)();
      return;
    }
    // Shift+Enter types a new line in a textarea.
    if (event.key === "Enter" && !(multiline && event.shiftKey) && typeof propsRef.current.onSubmit === "function") {
      event.preventDefault();
      (propsRef.current.onSubmit as (value: string) => void)(syncElementValue());
    }
  };

  const handle: InputRenderable = {
    editBuffer: {
      getText: () => composingRef.current ? valueRef.current : elementRef.current?.value ?? valueRef.current,
      setText: (nextText: string) => setValue(nextText),
    },
    // The caret the person sees, read when asked: a key handled before the
    // field re-renders (the command bar's Ctrl+W) edits where it is now.
    get cursorOffset() {
      const element = elementRef.current;
      return element && !composingRef.current ? element.selectionStart ?? cursorOffset : cursorOffset;
    },
    set cursorOffset(offset: number) {
      applyCursorOffset(offset);
    },
    setCursorOffset: applyCursorOffset,
    focus: () => elementRef.current?.focus(),
    blur: () => elementRef.current?.blur(),
    get focused() {
      const element = elementRef.current;
      return element != null && element.ownerDocument.activeElement === element;
    },
  };

  const elementProps = {
    ...cleanDomProps(props),
    ref: elementRef,
    value: composingValue ?? (controlledValue == null ? value : shownFieldValue(controlledValue, typedRef.current)),
    autoCorrect: "off",
    autoCapitalize: "off",
    autoComplete: getStringProp(props, "autoComplete") ?? "off",
    spellCheck: false,
    placeholder: getStringProp(props, "placeholder"),
    onInput: handleDomInput,
    onChange: handleDomInput,
    onMouseDown: () => focusOnPress(elementRef.current),
    onFocus: () => {
      setDomFocused(true);
      callTextHandler(propsRef.current.onFocus, elementRef.current?.value ?? valueRef.current);
    },
    onBlur: () => {
      setDomFocused(false);
      discardComposition();
      callTextHandler(propsRef.current.onBlur, syncElementValue());
    },
    onKeyDown: handleKeyDown,
    // A browser's one-line field already joins a paste's lines as words; a field that reads a list keeps each an entry.
    ...!multiline && props.joinPastedLines === "list" ? {
      onPaste: (event: ClipboardEvent<T>) => {
        const element = elementRef.current;
        const text = event.clipboardData?.getData("text/plain");
        if (!element || composingRef.current || !text || !/[\t\r\n]/.test(text)) return;
        event.preventDefault();
        element.setRangeText(joinPastedLines(text, "list"), element.selectionStart ?? element.value.length, element.selectionEnd ?? element.value.length, "end");
        handleValueChange(element.value);
      },
    } : {},
    onContextMenu: (event: MouseEvent<T>) => {
      if (!nativeContextMenu || !renderer.showContextMenu) return;
      elementRef.current?.focus();
      event.preventDefault();
      event.stopPropagation();
      void renderer.showContextMenu(editableTextContextMenuItems());
    },
    onSelect: () => {
      if (composingRef.current) return;
      setCursorOffset(elementRef.current?.selectionStart ?? valueRef.current.length);
      callTextHandler(propsRef.current.onCursorChange, valueRef.current);
    },
    style: textInputStyle(props, multiline),
  };

  return { elementRef, valueRef, setValue, cursorOffset, handle, elementProps };
}

export const WebInput = forwardRef<InputRenderable, Record<string, unknown>>(function WebInput(props, ref) {
  const field = useWebEditable<HTMLInputElement>(props, false);
  useImperativeHandle(ref, () => field.handle);
  return <input {...field.elementProps} />;
});

export const WebTextarea = forwardRef<TextareaRenderable, Record<string, unknown>>(function WebTextarea(props, ref) {
  const field = useWebEditable<HTMLTextAreaElement>(props, true);
  const { elementRef, valueRef, cursorOffset } = field;

  useImperativeHandle(ref, () => {
    const metrics = () => textareaMetrics(
      valueRef.current,
      elementRef.current?.selectionStart ?? cursorOffset,
      textareaColumnCount(props, elementRef.current),
      props.wrapText === true || props.wrapMode === "word" || props.wrapMode === "char",
    );
    const textarea = {
      get virtualLineCount() {
        return metrics().virtualLineCount;
      },
      get visualCursor() {
        return metrics().visualCursor;
      },
      setText: field.setValue,
      hasSelection: () => {
        const element = elementRef.current;
        return !!element && element.selectionStart !== element.selectionEnd;
      },
      syntaxStyle: null,
      addHighlight: () => {},
      clearLineHighlights: () => {},
    };
    // The field's own getters (its caret, its focus) stay live: a spread would keep what they read now.
    return Object.defineProperties(textarea, Object.getOwnPropertyDescriptors(field.handle)) as typeof textarea & InputRenderable;
  });

  return <textarea {...field.elementProps} />;
});
