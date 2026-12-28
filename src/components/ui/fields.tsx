import { Box, Input, Span, Text, TextAttributes, useUiCapabilities, useUiHost, type InputRenderable } from "../../ui";
import { useEffect, useLayoutEffect, useRef, useState, type ComponentType, type ReactNode, type RefObject } from "react";
import { placeInputCaret, textIndexAtCaret } from "../../ui/host";
import { useThemeColors } from "../../theme/theme-context";
import { placeholderText } from "../../theme/colors";
import { useRemoteUiNode } from "../../remote/semantic-tree";
import { remoteStringValue } from "../../remote/semantic-helpers";
import { truncateWithEllipsis } from "../../utils/text-wrap";
import { Button } from "./button";
import { NATIVE_CLIP_STYLE } from "./clip-style";
import { stepNumber } from "./number-step";
import { useAppLanguage } from "../../i18n/react";
import { scopedText, zhOnlyTemplate } from "../../i18n/scoped-display";

export interface FieldLabelProps {
  label: string;
  /** The form's current field. */
  active?: boolean;
  /** A label column this wide: the label is cut to fit and the column keeps its width. */
  width?: number;
  /** Cuts the label to fit without reserving a column. */
  maxWidth?: number;
}

/** A form field's label. */
export function FieldLabel({ label, active = false, width, maxWidth }: FieldLabelProps) {
  const colors = useThemeColors();
  const { nativePaneChrome } = useUiCapabilities();
  const ink = { fg: active ? colors.textBright : colors.textDim, attributes: active ? TextAttributes.BOLD : 0 };
  // The desktop cuts a long label where its column (or its most room) ends, in CSS.
  if (nativePaneChrome) return <Text width={width} maxWidth={maxWidth} {...ink} style={NATIVE_CLIP_STYLE}>{label}</Text>;
  const text = `${active ? "> " : "  "}${label}`;
  const fit = width ?? maxWidth;
  return (
    <Text width={width} {...ink}>
      {fit === undefined ? text : truncateWithEllipsis(text, fit)}
    </Text>
  );
}

export interface TextFieldProps {
  label?: string;
  /** Accessible name when the visible label is rendered separately. */
  accessibleLabel?: string;
  /**
   * Leaves the field out of remote control's UI tree, for an owner that
   * registers it itself under its own name (a form's field row).
   */
  remoteHidden?: boolean;
  /**
   * The form's current field, in a form that walks its fields with the
   * keyboard. The terminal marks its label with "> " and indents the other
   * labels to match; the desktop field's focus ring already shows it.
   */
  active?: boolean;
  /**
   * Puts the label in a column this wide beside the input rather than above
   * it, as a FieldLabel. `width` is then the whole row.
   */
  labelWidth?: number;
  value?: string;
  placeholder?: string;
  /** The most characters it takes; typing and pasting stop there. */
  maxLength?: number;
  focused?: boolean;
  disabled?: boolean;
  width?: number;
  inputRef?: RefObject<InputRenderable | null>;
  onChange?: (value: string) => void;
  onSubmit?: (value: string) => void;
  onBlur?: (value: string) => void;
  hint?: string;
  type?: "text" | "password" | "date" | "email";
  /** DOM autofill hint, e.g. "email" or "current-password"; terminal hosts ignore it. */
  autoComplete?: string;
  /** Well is a quiet filled field with an underline only while focused. */
  variant?: "default" | "plain" | "well";
  /**
   * `comfortable` is the form-page size on the DOM renderer: a taller field
   * with a tight label gap, for dialogs a user fills in rather than dense pane
   * chrome. Terminal hosts have one cell height and ignore it.
   */
  size?: "default" | "comfortable" | "large";
  /** Desktop and web only. An inline hint or control at the end of the field. */
  trailing?: ReactNode;
  backgroundColor?: string;
  textColor?: string;
  placeholderColor?: string;
  onMouseDown?: () => void;
  onKeyDown?: (event: {
    name?: string;
    shift?: boolean;
    defaultPrevented?: boolean;
    preventDefault(): void;
    stopPropagation(): void;
  }) => void;
}

/**
 * Desktop and web: the `style` of a Textarea that sits in its own framed box (a
 * prompt, a form's long field, a bio), so its text keeps off the frame as a
 * TextField's does. The terminal's box border already leaves that cell; pass
 * it only where `nativePaneChrome` is true.
 */
export const FRAMED_TEXTAREA_DESKTOP_STYLE = { padding: "6px var(--cell-w)", lineHeight: "var(--cell-h)" } as const;

/**
 * The field look on the desktop and the web (docs/pane-conventions.md, "Design
 * system"): a sunken fill inside the control border, the accent while focused.
 */
export function fieldFrameStyle(focused: boolean) {
  return {
    border: `1px solid ${focused ? "var(--gloom-accent)" : "var(--gloom-control-border)"}`,
    borderRadius: "var(--gloom-radius-md)",
    backgroundColor: "var(--gloom-surface-sunken)",
  } as const;
}

const PASSWORD_MASK_CHAR = "*";

function maskPassword(value: string): string {
  return PASSWORD_MASK_CHAR.repeat(value.length);
}

export function TextField(props: TextFieldProps) {
  return props.labelWidth === undefined ? <TextFieldControl {...props} /> : <InlineTextField {...props} />;
}

function InlineTextField({ label = "", labelWidth = 0, active, width, hint, onMouseDown, ...props }: TextFieldProps) {
  const colors = useThemeColors();
  const inputWidth = width === undefined ? undefined : Math.max(8, width - labelWidth - 1);
  return (
    <Box flexDirection="column" width={width}>
      <Box height={1} flexDirection="row" alignItems="center" gap={1} onMouseDown={onMouseDown}>
        <FieldLabel label={label} active={active} width={labelWidth} />
        <TextFieldControl {...props} accessibleLabel={props.accessibleLabel ?? label} width={inputWidth} onMouseDown={onMouseDown} />
      </Box>
      {hint ? (
        <Box paddingLeft={labelWidth + 1}>
          <Text fg={colors.textMuted} wrapText width={inputWidth}>{hint}</Text>
        </Box>
      ) : null}
    </Box>
  );
}

function TextFieldControl({
  label,
  accessibleLabel,
  remoteHidden = false,
  active,
  value,
  placeholder,
  maxLength,
  focused,
  disabled = false,
  width,
  inputRef,
  onChange,
  onSubmit,
  onBlur,
  hint,
  type = "text",
  autoComplete,
  variant = "default",
  size = "default",
  trailing,
  backgroundColor,
  textColor,
  placeholderColor,
  onMouseDown,
  onKeyDown,
}: TextFieldProps) {
  const colors = useThemeColors();
  backgroundColor ??= variant === "well" ? colors.panel : colors.bg;
  textColor ??= colors.text;
  // The label takes a caller's placeholder colour, dim otherwise; the placeholder is the role.
  const labelColor = placeholderColor ?? colors.textDim;
  const placeholderFg = placeholderColor ?? placeholderText(colors);
  const localInputRef = useRef<InputRenderable>(null);
  const resolvedInputRef = inputRef ?? localInputRef;
  // The field's one node: the input under it is hidden, so a value typed
  // here is listed once, with the field's name and type beside it.
  useRemoteUiNode(remoteHidden ? null : {
    role: "text-field",
    label: accessibleLabel ?? label ?? placeholder,
    disabled,
    actions: {
      focus: () => { if (!disabled) resolvedInputRef.current?.focus?.(); },
      setValue: (input) => {
        const nextValue = remoteStringValue(input);
        if (!disabled) onChange?.(nextValue);
      },
      submit: (input) => {
        const nextValue = remoteStringValue(input, value ?? "");
        if (!disabled) onSubmit?.(nextValue);
      },
      blur: () => onBlur?.(value ?? ""),
    },
    // A password is listed masked, as it is drawn: agents and tools read the remote UI tree.
    metadata: { value: type === "password" && value ? maskPassword(value) : value, placeholder, focused, type, variant },
  });
  const HostTextField = useUiHost().TextField as ComponentType<TextFieldProps> | undefined;
  if (HostTextField) {
    return (
      <HostTextField
        label={label}
        accessibleLabel={accessibleLabel}
        value={value}
        placeholder={placeholder}
        maxLength={maxLength}
        focused={focused && !disabled}
        disabled={disabled}
        width={width}
        inputRef={resolvedInputRef}
        onChange={onChange}
        onSubmit={onSubmit}
        onBlur={onBlur}
        hint={hint}
        type={type}
        autoComplete={autoComplete}
        variant={variant}
        size={size}
        trailing={trailing}
        backgroundColor={backgroundColor}
        textColor={textColor}
        placeholderColor={placeholderColor}
        onMouseDown={onMouseDown}
        onKeyDown={onKeyDown}
      />
    );
  }

  const currentValueRef = useRef(value ?? "");
  const [cursorOffset, setCursorOffset] = useState((value ?? "").length);
  const isPassword = type === "password";
  const currentValue = value ?? "";
  const maskedValue = maskPassword(currentValue);
  const maskedDisplay = maskedValue.length > 0 ? maskedValue : (placeholder ?? "");
  const maskedTextColor = maskedValue.length > 0 ? textColor : placeholderFg;

  // The masked copy of a password is drawn one character a string unit, so it takes the caret as an index.
  const caretIndex = (fallbackValue: string) => {
    const input = resolvedInputRef.current;
    return input?.cursorOffset === undefined ? fallbackValue.length : textIndexAtCaret(input, input.cursorOffset);
  };

  useEffect(() => {
    currentValueRef.current = currentValue;
    setCursorOffset(caretIndex(currentValue));
  }, [currentValue, resolvedInputRef]);

  const syncCursorOffset = (fallbackValue = currentValueRef.current) => {
    setCursorOffset(caretIndex(fallbackValue));
  };

  const maskedCursorOffset = currentValue.length > 0
    ? Math.max(0, Math.min(cursorOffset, currentValue.length))
    : 0;
  const maskedBefore = maskedDisplay.slice(0, maskedCursorOffset);
  const maskedCursorChar = maskedDisplay[maskedCursorOffset] ?? " ";
  const maskedAfter = maskedDisplay.slice(maskedCursorOffset + (maskedCursorOffset < maskedDisplay.length ? 1 : 0));

  return (
    <Box flexDirection="column">
      {label && (
        <Box height={1}>
          <Text fg={labelColor}>{active === undefined ? label : `${active ? "> " : "  "}${label}`}</Text>
        </Box>
      )}
      <Box height={1} onMouseDown={() => {
        if (disabled) return;
        onMouseDown?.();
        resolvedInputRef.current?.focus?.();
      }}>
        <Input
          ref={resolvedInputRef}
          data-gloom-remote-hidden
          type={type}
          width={width}
          value={value}
          selectable={!isPassword}
          placeholder={isPassword ? "" : placeholder}
          {...(maxLength === undefined ? {} : { maxLength })}
          focused={focused && !disabled}
          textColor={isPassword ? backgroundColor : textColor}
          placeholderColor={placeholderFg}
          backgroundColor={backgroundColor}
          selectionBg={isPassword ? backgroundColor : undefined}
          selectionFg={isPassword ? backgroundColor : undefined}
          showCursor={!isPassword}
          onKeyDown={(event: Parameters<NonNullable<TextFieldProps["onKeyDown"]>>[0]) => {
            if (disabled) { event.preventDefault(); event.stopPropagation(); return; }
            onKeyDown?.(event);
          }}
          onCursorChange={() => syncCursorOffset()}
          onInput={(nextValue: string) => {
            if (disabled) return;
            currentValueRef.current = nextValue;
            syncCursorOffset(nextValue);
            onChange?.(nextValue);
          }}
          onChange={(nextValue: string) => {
            // The input commits on blur what onInput already reported. A field
            // the form has since cleared and swapped out still blurs when the
            // next one takes focus, and passing its old text on would put it
            // back into the cleared draft.
            if (disabled || nextValue === currentValueRef.current) return;
            currentValueRef.current = nextValue;
            syncCursorOffset(nextValue);
            onChange?.(nextValue);
          }}
          onSubmit={() => { if (!disabled) onSubmit?.(currentValueRef.current); }}
          onBlur={() => onBlur?.(currentValueRef.current)}
        />
        {isPassword && (
          <Box
            position="absolute"
            left={0}
            top={0}
            height={1}
            width={width}
            onMouseDown={() => {
              onMouseDown?.();
              resolvedInputRef.current?.focus?.();
            }}
          >
            <Text fg={maskedTextColor} selectable={false}>
              {maskedBefore}
              {focused && (
                <Span bg={maskedTextColor} fg={backgroundColor}>{maskedCursorChar}</Span>
              )}
              {focused ? maskedAfter : maskedDisplay.slice(maskedBefore.length)}
            </Text>
          </Box>
        )}
      </Box>
      {hint && (
        <Box height={1}>
          <Text fg={colors.textMuted}>{hint}</Text>
        </Box>
      )}
    </Box>
  );
}

export function sanitizeNumberInput(value: string, _allowDecimal: boolean, allowNegative: boolean): string {
  // Integer fields must reject fractions at validation. Dropping either
  // separator while editing would turn 1.5 or 1,5 into 15.
  let next = (value.match(/[0-9.,-]/g) ?? []).join("");
  if (!allowNegative) next = next.replace(/-/g, "");
  if (allowNegative) next = next.replace(/(?!^)-/g, "");

  return next;
}

export interface NumberFieldProps extends Omit<TextFieldProps, "onChange" | "onSubmit" | "onBlur"> {
  allowDecimal?: boolean;
  allowNegative?: boolean;
  /** Opt-in shared minus/plus, pointer wheel and Up/Down stepping. Not an exchange tick unless the caller supplies one. */
  step?: number;
  min?: number;
  max?: number;
  onChange?: (value: string) => void;
  onSubmit?: (value: string) => void;
  onBlur?: (value: string) => void;
}

export function NumberField({
  allowDecimal = true,
  allowNegative = false,
  onChange,
  onSubmit,
  onBlur,
  step,
  min,
  max,
  ...props
}: NumberFieldProps) {
  const language = useAppLanguage();
  const colors = useThemeColors();
  const native = useUiCapabilities().nativePaneChrome;
  const well = props.variant === "well";
  const valueRef = useRef(props.value ?? "");
  valueRef.current = props.value ?? "";
  const localInput = useRef<InputRenderable | null>(null);
  const inputRef = props.inputRef ?? localInput;
  const stepping = step !== undefined;
  const pendingCursor = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    const cursor = pendingCursor.current, input = inputRef.current;
    if (cursor === undefined || !input) return;
    pendingCursor.current = undefined;
    placeInputCaret(input, Math.min(cursor, (props.value ?? "").length));
  }, [props.value, inputRef]);
  const change = (value: string) => {
    if (props.disabled) return;
    valueRef.current = value;
    onChange?.(value);
  };
  const next = (direction: 1 | -1) => step === undefined ? undefined : stepNumber(valueRef.current, direction, step, min ?? (allowNegative ? undefined : 0), max);
  const advance = (direction: 1 | -1) => {
    if (props.disabled) return;
    const value = next(direction);
    if (value === undefined) return;
    // Restore after the controlled value commits, not before the DOM input updates.
    pendingCursor.current = inputRef.current?.cursorOffset;
    change(value);
  };
  const field = <TextField
    {...props}
    variant={stepping && well ? "plain" : props.variant}
    backgroundColor={well ? colors.panel : props.backgroundColor}
    label={stepping ? undefined : props.label}
    accessibleLabel={props.accessibleLabel ?? props.label}
    inputRef={inputRef}
    width={stepping && props.width !== undefined ? Math.max(6, props.width - 8) : props.width}
    onChange={(value) => change(sanitizeNumberInput(value, allowDecimal, allowNegative))}
    onSubmit={(value) => { if (!props.disabled) onSubmit?.(sanitizeNumberInput(value, allowDecimal, allowNegative)); }}
    onBlur={(value) => { if (!props.disabled) onBlur?.(sanitizeNumberInput(value, allowDecimal, allowNegative)); }}
    onKeyDown={(event) => {
      if (stepping && (event.name === "up" || event.name === "down")) {
        event.preventDefault(); event.stopPropagation(); advance(event.name === "up" ? 1 : -1); return;
      }
      props.onKeyDown?.(event);
    }}
  />;
  if (!stepping) return field;
  const name = scopedText("field:", props.accessibleLabel ?? props.label ?? "value", language);
  return <Box flexDirection="column" width={props.width}>
    {props.label ? <FieldLabel label={props.label} active={props.active} /> : null}
    <Box flexDirection="row" alignItems="center" gap={1} backgroundColor={well ? colors.panel : undefined}
      // An outline says the well takes typing even before it has focus.
      style={native && well ? { borderRadius: "var(--gloom-radius-sm)", paddingLeft: 6, boxShadow: props.focused ? `inset 0 0 0 1px ${colors.borderFocused}, inset 0 -2px ${colors.borderFocused}` : `inset 0 0 0 1px ${colors.border}` } : undefined}
      onMouseScroll={(event: { scroll?: { direction?: string }; preventDefault(): void; stopPropagation(): void }) => {
      if (props.disabled || !["up", "down"].includes(event.scroll?.direction ?? "")) return;
      event.preventDefault(); event.stopPropagation();
      advance(event.scroll?.direction === "up" ? 1 : -1);
    }}>
      {field}
      <Button label={zhOnlyTemplate("Decrease {label}", { label: name }, language)} displayLabel="-" variant={well ? "plain" : undefined} width={3} compact disabled={props.disabled || next(-1) === undefined} onPress={() => { inputRef.current?.focus?.(); advance(-1); }} />
      <Button label={zhOnlyTemplate("Increase {label}", { label: name }, language)} displayLabel="+" variant={well ? "plain" : undefined} width={3} compact disabled={props.disabled || next(1) === undefined} onPress={() => { inputRef.current?.focus?.(); advance(1); }} />
    </Box>
  </Box>;
}
