import { RGBA, StyledText as OpenTuiStyledText, SyntaxStyle, TextAttributes as OpenTuiTextAttributes, type InputRenderable } from "@opentui/core";
import { createElement, forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { UiHost, TextProps } from "../../ui/host";
import { renderAsciiText } from "../../ui/ascii-font";
import { scrollBoxScrollsVertically } from "../../ui/scroll-box-axis";
import { blendHex } from "../../theme/colors";
import { useThemeColors } from "../../theme/theme-context";
import { OpenTuiImageSurface } from "./image/surface";
import { OpenTuiChartSurface } from "./chart-surface";
import { joinPastedLines } from "../../utils/pasted-lines";
import { withoutControlCharacters } from "../../utils/untrusted-text";
import { mapTextAttributes, mapTextContent, plainTextChildren } from "./text-content";

interface OpenTuiPrimitiveProps {
  children?: ReactNode;
  [key: string]: unknown;
}

// A padding or margin edge falls back to the broader prop still passed, so
// dropping paddingLeft under paddingX keeps paddingX on that edge.
const EDGE_FALLBACKS: Record<string, readonly string[]> = {
  padding: [],
  paddingX: ["padding"],
  paddingY: ["padding"],
  paddingTop: ["paddingY", "padding"],
  paddingBottom: ["paddingY", "padding"],
  paddingLeft: ["paddingX", "padding"],
  paddingRight: ["paddingX", "padding"],
  margin: [],
  marginX: ["margin"],
  marginY: ["margin"],
  marginTop: ["marginY", "margin"],
  marginBottom: ["marginY", "margin"],
  marginLeft: ["marginX", "margin"],
  marginRight: ["marginX", "margin"],
};

const LAYOUT_DEFAULTS: Record<string, unknown> = {
  width: "auto",
  height: "auto",
  top: "auto",
  right: "auto",
  bottom: "auto",
  left: "auto",
  minWidth: undefined,
  minHeight: undefined,
  maxWidth: undefined,
  maxHeight: undefined,
  flexBasis: undefined,
  position: "relative",
  overflow: "visible",
};

function isLayoutProp(key: string): boolean {
  return key in EDGE_FALLBACKS || key in LAYOUT_DEFAULTS;
}

function hasNumericSize(props: OpenTuiPrimitiveProps): boolean {
  return typeof props.width === "number" || typeof props.height === "number";
}

interface AppliedLayout {
  keys: Set<string>;
  forcedFlexShrink: boolean;
}

/** @opentui/react sends null for a prop that is no longer passed, and the core layout setters ignore null. */
function withLayoutResets(props: OpenTuiPrimitiveProps, applied: AppliedLayout): OpenTuiPrimitiveProps {
  let next: OpenTuiPrimitiveProps | null = null;
  for (const key of applied.keys) {
    if (props[key] != null) continue;
    next ??= { ...props };
    const fallbacks = EDGE_FALLBACKS[key];
    next[key] = fallbacks
      ? fallbacks.map((fallback) => props[fallback]).find((value) => value != null) ?? 0
      : LAYOUT_DEFAULTS[key];
  }
  // A numeric width or height forces flexShrink to 0 in the core; restore the
  // default once no numeric size is left, unless the caller set flexShrink.
  if (props.flexShrink == null) {
    if (hasNumericSize(props)) {
      applied.forcedFlexShrink = true;
    } else if (applied.forcedFlexShrink) {
      next ??= { ...props };
      next.flexShrink = 1;
    }
  }
  for (const key in props) {
    if (props[key] != null && isLayoutProp(key)) applied.keys.add(key);
  }
  return next ?? props;
}

function createOpenTuiPrimitive(tagName: string) {
  return forwardRef<unknown, OpenTuiPrimitiveProps>(function OpenTuiPrimitive(
    { children, ...props },
    ref,
  ) {
    const appliedLayout = useRef<AppliedLayout>({ keys: new Set(), forcedFlexShrink: false });
    return createElement(
      tagName as any,
      { ...withLayoutResets(props, appliedLayout.current), ref },
      children as ReactNode,
    );
  });
}

function stripTextProps({ bold, underline, inverse, dim, italic, strikethrough, ...props }: TextProps) {
  return props;
}

const OpenTuiBox = createOpenTuiPrimitive("box");
const OpenTuiScrollBoxPrimitive = createOpenTuiPrimitive("scrollbox");
/** How far a scrollbar's thumb stands out from the page: there when looked for, quieter than any text. */
const SCROLLBAR_THUMB_STRENGTH = 0.28;
// The native box scrolls vertically unless scrollY is false; the shared rule
// also keeps the one-row horizontal strips from scrolling on that axis.
const OpenTuiScrollBox = forwardRef<unknown, OpenTuiPrimitiveProps>(function OpenTuiScrollBox(props, ref) {
  const colors = useThemeColors();
  // The core draws every scrollbar in one light grey on a dark strip, whatever the theme.
  const scrollbarOptions = useMemo(() => ({
    trackOptions: { foregroundColor: blendHex(colors.bg, colors.text, SCROLLBAR_THUMB_STRENGTH), backgroundColor: colors.bg },
  }), [colors.bg, colors.text]);
  return createElement(OpenTuiScrollBoxPrimitive, { scrollbarOptions, ...props, scrollY: scrollBoxScrollsVertically(props), ref });
});
const OpenTuiInputPrimitive = createOpenTuiPrimitive("input");

/**
 * A field's placeholder in the terminal's dim role: faint as well as in the placeholder colour, so an
 * example value (`10`, `USD`) does not read as one typed, nor as the hint under the field in the same muted colour (review, 12 Nov 2026: AP's placeholders and hints were one grey).
 */
function dimPlaceholder(props: OpenTuiPrimitiveProps): OpenTuiPrimitiveProps {
  const { placeholder, placeholderColor } = props as { placeholder?: unknown; placeholderColor?: unknown };
  if (typeof placeholder !== "string" || placeholder.length === 0) return props;
  // One styled text per placeholder and colour, so a re-render does not hand the field a new one to apply.
  const key = `${typeof placeholderColor === "string" ? placeholderColor : ""}\u0000${placeholder}`;
  let styled = dimPlaceholders.get(key);
  if (!styled) {
    if (dimPlaceholders.size >= 256) dimPlaceholders.clear();
    styled = new OpenTuiStyledText([{
      __isChunk: true,
      text: withoutControlCharacters(placeholder),
      fg: typeof placeholderColor === "string" ? RGBA.fromHex(placeholderColor) : undefined,
      attributes: OpenTuiTextAttributes.DIM,
    }] as any);
    dimPlaceholders.set(key, styled);
  }
  return { ...props, placeholder: styled };
}
const dimPlaceholders = new Map<string, OpenTuiStyledText>();

interface PasteEventLike {
  bytes: Uint8Array;
}

/**
 * A one-line field drops the line breaks of a paste, which fuses a pasted
 * column of symbols into one word; a browser's field turns each break into a
 * space. `joinPastedLines` does the same here, for the fields that read a
 * list, or with `"list"` keeps each line an entry (`PastedLines`).
 * Sync controlled values separately: the native value setter emits input,
 * but applying a prop is not an edit and must not write back to the form.
 */
const OpenTuiInput = forwardRef<InputRenderable, OpenTuiPrimitiveProps>(function OpenTuiInput({ joinPastedLines: join, onPaste, value, onInput, ...props }, ref) {
  const inputRef = useRef<InputRenderable>(null);
  const initialValue = useRef(value);
  const syncingValue = useRef(false);
  useImperativeHandle(ref, () => inputRef.current!, []);
  // OpenTUI leaves the caret at a filled-in value's string length, but counts it in cells, which
  // is short of the end after wide characters. Effects of the field's owner run after these.
  useLayoutEffect(() => {
    inputRef.current?.gotoBufferEnd();
  }, []);
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input || typeof value !== "string" || input.value === value) return;
    syncingValue.current = true;
    try {
      input.value = value;
      input.gotoBufferEnd();
    } finally {
      syncingValue.current = false;
    }
  }, [value]);
  const handlePaste = typeof onPaste === "function" ? onPaste as (event: PasteEventLike) => void : null;
  return createElement(OpenTuiInputPrimitive, {
    ...dimPlaceholder(props),
    ref: inputRef,
    value: initialValue.current,
    onInput: typeof onInput === "function" ? (nextValue: string) => {
      if (!syncingValue.current) onInput(nextValue);
    } : undefined,
    onPaste: join === true || join === "list" || handlePaste
      ? (event: PasteEventLike) => {
        if (join === true || join === "list") event.bytes = new TextEncoder().encode(joinPastedLines(new TextDecoder().decode(event.bytes), join));
        handlePaste?.(event);
      }
      : undefined,
  });
});
const OpenTuiTextareaPrimitive = createOpenTuiPrimitive("textarea");
const OpenTuiTextarea = forwardRef<unknown, OpenTuiPrimitiveProps>(function OpenTuiTextarea(props, ref) {
  return createElement(OpenTuiTextareaPrimitive, { ...dimPlaceholder(props), ref });
});
const OpenTuiMediaSurface = createOpenTuiPrimitive("box");

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

const OpenTuiSpinnerMark = forwardRef<unknown, OpenTuiPrimitiveProps & { name?: string; color?: string }>(
  function OpenTuiSpinnerMark({ name: _name, color, ...props }, ref) {
    const [frame, setFrame] = useState(0);
    useEffect(() => {
      const timer = setInterval(() => setFrame((current) => (current + 1) % SPINNER_FRAMES.length), 80);
      return () => clearInterval(timer);
    }, []);
    return createElement("text" as any, {
      ...props,
      ref,
      fg: color,
      content: SPINNER_FRAMES[frame],
    });
  },
);

const OpenTuiText = forwardRef<unknown, TextProps>(function OpenTuiText({ children, ...props }, ref) {
  const textProps = stripTextProps(props);
  return createElement("text" as any, {
    ...textProps,
    ref,
    content: mapTextContent(textProps.content),
    attributes: mapTextAttributes(props.attributes as number | undefined, props),
  }, plainTextChildren(children as ReactNode));
});

const OpenTuiSpan = forwardRef<unknown, TextProps>(function OpenTuiSpan({ children, ...props }, ref) {
  return createElement("span" as any, {
    ...stripTextProps(props),
    ref,
    attributes: mapTextAttributes(props.attributes as number | undefined, props),
  }, plainTextChildren(children as ReactNode));
});

const OpenTuiStrong = forwardRef<unknown, TextProps>(function OpenTuiStrong({ children, ...props }, ref) {
  return createElement("strong" as any, { ...stripTextProps(props), ref }, plainTextChildren(children as ReactNode));
});

const OpenTuiUnderline = forwardRef<unknown, TextProps>(function OpenTuiUnderline({ children, ...props }, ref) {
  return createElement("u" as any, { ...stripTextProps(props), ref }, plainTextChildren(children as ReactNode));
});

export const openTuiUiHost: UiHost = {
  kind: "opentui",
  capabilities: {
    nativeCharts: true,
    publicSharing: true,
  },
  Box: OpenTuiBox as UiHost["Box"],
  Text: OpenTuiText as UiHost["Text"],
  Span: OpenTuiSpan as UiHost["Span"],
  Strong: OpenTuiStrong as UiHost["Strong"],
  Underline: OpenTuiUnderline as UiHost["Underline"],
  ScrollBox: OpenTuiScrollBox as UiHost["ScrollBox"],
  Input: OpenTuiInput as UiHost["Input"],
  Textarea: OpenTuiTextarea as UiHost["Textarea"],
  ChartSurface: OpenTuiChartSurface,
  ImageSurface: OpenTuiImageSurface,
  MediaSurface: OpenTuiMediaSurface as UiHost["MediaSurface"],
  SpinnerMark: OpenTuiSpinnerMark as UiHost["SpinnerMark"],
  AsciiText: ({ text, font = "tiny", color, fg, bg, backgroundColor, selectable = false, scale: _scale, ...props }) => {
    const resolvedColor = color ?? fg;
    const resolvedBackground = backgroundColor ?? bg;
    if (font === "wordmark") {
      return createElement(
        "box" as any,
        { ...props, flexDirection: props.flexDirection ?? "column" },
        renderAsciiText(text, font).map((line, index) => createElement("text" as any, {
          key: index,
          fg: resolvedColor,
          bg: resolvedBackground,
          selectable,
        }, line)),
      );
    }
    return createElement("ascii-font" as any, {
      ...props,
      text,
      font,
      color: resolvedColor,
      backgroundColor: resolvedBackground,
      selectable,
    });
  },
  createSyntaxStyle: () => SyntaxStyle.create(),
  colorFromHex: (hex) => RGBA.fromHex(hex),
};
