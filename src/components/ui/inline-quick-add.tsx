import { useEffect, useMemo, type ReactNode, type RefObject } from "react";
import { Box, Input, Text, useUiCapabilities, type InputRenderable } from "../../ui";
import { colors, placeholderText } from "../../theme/colors";
import { Icon } from "./icon";
import { PASTED_LIST_MAX_LENGTH, type PastedLines } from "../../utils/pasted-lines";

export interface InlineQuickAddRowProps {
  value: string;
  active: boolean;
  paneFocused: boolean;
  width: number;
  rowWidth?: number | "100%";
  placeholder: string;
  inputRef: RefObject<InputRenderable | null>;
  preview?: ReactNode;
  minInputWidth?: number;
  maxInputWidth?: number;
  onFocusRequest: () => void;
  onChange: (value: string) => void;
  onSubmit: (value: string) => void;
  onFocus?: () => void;
  onBlur: () => void;
  onCancel?: () => void;
  /** A paste of several lines is one line of them, each break a space, or with `"list"` each line an entry (`PastedLines`). */
  joinPastedLines?: PastedLines;
}

/** The terminal field's scrolled window over its text; a DOM input has none. */
interface FieldView {
  getViewport?(): { offsetX: number; offsetY: number; width: number; height: number };
  setViewport?(x: number, y: number, width: number, height: number): void;
}

/** Shared one-row composer used by pane-native inline add flows. */
export function InlineQuickAddRow({
  value,
  active,
  paneFocused,
  width,
  rowWidth = "100%",
  placeholder,
  inputRef,
  preview,
  minInputWidth,
  maxInputWidth = 18,
  onFocusRequest,
  onChange,
  onSubmit,
  onFocus,
  onBlur,
  onCancel,
  joinPastedLines,
}: InlineQuickAddRowProps) {
  const inputWidth = useMemo(() => {
    const queryWidth = [...value.trim()].length;
    if (queryWidth > 0) {
      // A typed query hugs its preview unless the caller asked for a wider field.
      // The cursor and the next keystroke both need a cell: a key lands before
      // the field widens, and with one cell to spare the input scrolled its
      // first character out of view (OMV.VI read "MV.VI"). The terminal field
      // also keeps a fifth of its width clear after the cursor, so a longer
      // symbol needs that much more (USDTRY=X read "SDTRY=X").
      return Math.max(minInputWidth ?? 4, Math.min(maxInputWidth, queryWidth + 2 + Math.floor(queryWidth / 4)));
    }
    return Math.max(minInputWidth ?? 6, Math.min(10, Math.floor(width * 0.18)));
  }, [maxInputWidth, minInputWidth, value, width]);
  // A field that ran out of room scrolls its text, and keeps that scroll once the text fits again: keys typed
  // faster than the field widens left USDTRY=X reading "SDTRY=X". Text that fits shows from its first character.
  useEffect(() => {
    const view = (inputRef.current as { editorView?: FieldView } | null)?.editorView;
    const viewport = view?.getViewport?.();
    if (!viewport || viewport.offsetX === 0 || [...value].length >= inputWidth) return;
    view?.setViewport?.(0, viewport.offsetY, inputWidth, viewport.height);
  }, [inputRef, inputWidth, value]);
  const hasPreview = preview !== undefined && preview !== null;
  const previewWidth = Math.max(4, width - inputWidth - 5);
  const { nativePaneChrome } = useUiCapabilities();
  const handleMouseDown = (event: {
    preventDefault?: () => void;
    target?: { tagName?: string };
  }) => {
    if (event.target?.tagName?.toUpperCase() !== "INPUT") {
      event.preventDefault?.();
    }
    onFocusRequest();
  };
  const input = (
    <Input
      ref={inputRef}
      value={value}
      focused={active && paneFocused}
      placeholder={placeholder}
      placeholderColor={placeholderText()}
      textColor={colors.text}
      backgroundColor={nativePaneChrome ? "transparent" : colors.panel}
      onInput={onChange}
      onChange={onChange}
      onSubmit={onSubmit}
      onFocus={onFocus}
      onBlur={onBlur}
      onEscape={onCancel}
      joinPastedLines={joinPastedLines}
      // A pasted list runs past the field's stock thousand characters.
      {...joinPastedLines ? { maxLength: PASTED_LIST_MAX_LENGTH } : {}}
    />
  );

  if (nativePaneChrome) {
    // A row across the pane is a band like the query bar: chrome height, the
    // field as its leading segment. A fixed-width control (a chart's series
    // picker) keeps its one-cell row.
    const band = rowWidth === "100%";
    return (
      <Box
        width={rowWidth}
        flexDirection="row"
        flexShrink={0}
        overflow="hidden"
        {...(band ? {} : { height: 1, gap: 1, paddingX: 1, backgroundColor: colors.panel })}
        onMouseDown={handleMouseDown}
        data-gloom-role="inline-quick-add"
        data-gloom-interactive="true"
        data-band={band ? "true" : undefined}
        data-active={active ? "true" : undefined}
      >
        <Box data-gloom-role="inline-quick-add-field" flexDirection="row" alignItems="center" flexShrink={0} gap={band ? undefined : 1}>
          <Icon name="plus" size={11} color={active ? colors.text : colors.textMuted} />
          <Box width={inputWidth} flexShrink={0}>{input}</Box>
        </Box>
        {hasPreview ? (
          <Box data-gloom-role="inline-quick-add-preview" minWidth={0} flexGrow={1} flexDirection="row" alignItems="center" overflow="hidden">
            {preview}
          </Box>
        ) : null}
      </Box>
    );
  }

  return (
    <Box
      height={1}
      width={rowWidth}
      flexDirection="row"
      flexShrink={0}
      paddingX={1}
      overflow="hidden"
      backgroundColor={colors.panel}
      onMouseDown={handleMouseDown}
      data-gloom-role="inline-quick-add"
      data-gloom-interactive="true"
    >
      <Text fg={active ? colors.text : colors.textDim}>+</Text>
      <Box width={1} />
      <Box width={inputWidth} flexShrink={0}>
        {input}
      </Box>
      {hasPreview ? (
        <>
          <Box width={1} flexShrink={0} />
          <Box width={previewWidth} minWidth={0} flexGrow={1} overflow="hidden">
            {preview}
          </Box>
        </>
      ) : null}
    </Box>
  );
}
