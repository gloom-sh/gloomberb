import { useCallback, useImperativeHandle, useRef, type Ref } from "react";
import { useRemoteUiNode } from "../../remote/semantic-tree";
import { useFocusOwningPane } from "../../state/app/context";
import { useThemeColors } from "../../theme/theme-context";
import { Box, Text, TextAttributes, useUiCapabilities } from "../../ui";
import { useDialog } from "../../ui/dialog";
import { dialogAnchorOf } from "../../ui/dialog-anchor";
import { choiceDialog } from "./choice-dialog";
import { SelectField, openSelectField, type SelectFieldHandle } from "./select-field";
import { Button } from "./button";
import { WEB_CELL_WIDTH } from "../../theme/font-scale";
import { useAppLanguage } from "../../i18n/react";
import { zhOnlyText } from "../../i18n/scoped-display";

/** A form field's label on the desktop: bold, as TextField draws it. */
/** The label belongs to the box under it, as a text field's does. */
const FORM_FIELD_STYLE = { gap: "var(--gloom-space-xs)" } as const;
const FORM_LABEL_STYLE = { fontWeight: "var(--gloom-weight-bold)" } as const;

export interface SelectControl {
  open(): void;
}

export interface SelectButtonOption<T extends string = string> {
  /** False for names supplied by the user. */
  translate?: boolean;
  value: T;
  label: string;
  /** Heading for a contiguous group of choices; never selectable itself. */
  group?: string;
  /** Trigger wording when the full label is too wide for a pane header. */
  short?: string;
  /** Explicit display wording for the option. */
  displayLabel?: string;
  /** Explicit shorter display wording for a narrow trigger. */
  displayShort?: string;
  /** Explicit display description. */
  displayDescription?: string;
  description?: string;
  /** Other words the terminal's choice filter finds the option by, never shown (ChoiceDialogChoice.keywords). */
  keywords?: readonly string[];
  disabled?: boolean;
  /** A key that picks this option, shown beside it where there is room (e.g. "1"). */
  hint?: string;
  /** Tints the option in the menu, e.g. a status in its tone; the label carries the meaning. */
  color?: string;
}

export interface SelectButtonProps<T extends string = string> {
  /** Names the dimension, e.g. "Prem". Shown before the value on the trigger. */
  label: string;
  value: T;
  options: readonly SelectButtonOption<T>[];
  onChange: (value: T) => void;
  /** Dialog title. Defaults to `label`. */
  title?: string;
  disabled?: boolean;
  /** Draws the value as active. */
  emphasized?: boolean;
  idPrefix?: string;
  showLabel?: boolean;
  /** `inline`: the label and the value in a row, in a toolbar. */
  variant?: "inline" | "field" | "form" | "well";
  width?: number;
  onFocus?: () => void;
  /** Opens the choices from the keyboard. */
  controlRef?: Ref<SelectControl>;
}

/**
 * Single-select control usable inside a pane body, not just the settings dialog.
 * Desktop gets a real `<select>`; the terminal has no dropdown primitive, so it
 * opens the standard choice dialog, which shows the full option labels instead
 * of making people click a chip repeatedly to discover what the values are.
 */
export function SelectButton<T extends string = string>({
  label,
  value,
  options,
  onChange,
  title,
  disabled = false,
  emphasized = false,
  idPrefix,
  showLabel = true,
  variant = "inline",
  width,
  onFocus,
  controlRef,
}: SelectButtonProps<T>) {
  const language = useAppLanguage();
  const colors = useThemeColors();
  const isDesktopWeb = useUiCapabilities().nativePaneChrome === true;
  const dialog = useDialog();
  const focusOwningPane = useFocusOwningPane();
  const current = options.find((option) => option.value === value);
  const optionLabel = (option: SelectButtonOption<T>, lang = language) => option.displayLabel
    ?? (lang === "zh-CN" && option.translate === true ? zhOnlyText(option.label, lang) : option.label);
  const optionShort = (option: SelectButtonOption<T>, lang = language) => option.displayShort
    ?? (option.short ? (lang === "zh-CN" && option.translate === true ? zhOnlyText(option.short, lang) : option.short) : undefined);
  const optionDescription = (option: SelectButtonOption<T>, lang = language) => option.displayDescription
    ?? (option.description ? (lang === "zh-CN" && option.translate === true ? zhOnlyText(option.description, lang) : option.description) : undefined);
  const selectFieldRef = useRef<SelectFieldHandle | null>(null);

  const selectValue = useCallback((next: unknown) => {
    const candidate = typeof next === "string" ? next : (next as { value?: string })?.value;
    const match = options.find((option) => option.value === candidate);
    if (disabled || !match || match.disabled || match.value === value) return;
    onChange(match.value);
  }, [disabled, onChange, options, value]);
  const selectValueRef = useRef(selectValue);
  selectValueRef.current = selectValue;

  // Same parity as Button and Tabs: the control has to be drivable without a
  // mouse for remote control and UI automation.
  useRemoteUiNode({
    role: "select",
    label,
    disabled,
    actions: { select: selectValue },
    metadata: {
      value,
      options: options.map((option) => ({ value: option.value, label: optionLabel(option, language) })),
    },
  });

  const openDialog = useCallback((event?: { stopPropagation?: () => void; preventDefault?: () => void }) => {
    event?.stopPropagation?.();
    event?.preventDefault?.();
    if (event) focusOwningPane();
    if (disabled) return;
    onFocus?.();
    if (isDesktopWeb) {
      openSelectField(selectFieldRef.current);
      return;
    }
    void choiceDialog(dialog, {
      // A click opens the list at the control, not in the middle of the screen.
      anchor: dialogAnchorOf(event),
      title: title ?? label,
      selectedChoiceId: value,
      choices: options.map((option) => ({
        id: option.value,
        label: option.displayLabel ?? option.label,
        translate: option.displayLabel === undefined ? option.translate : false,
        group: option.group,
        description: optionDescription(option),
        keywords: option.keywords,
        disabled: option.disabled,
        color: option.color,
      })),
      logSource: "ui.select-button",
      logMessage: "Choose select option failed",
    }).then((next) => selectValueRef.current(next));
  }, [dialog, disabled, focusOwningPane, isDesktopWeb, label, language, onFocus, options, title, value]);

  useImperativeHandle(controlRef, () => ({ open: openDialog }), [openDialog]);

  // The pane gives the width in cells, as it does the terminal's.
  const fieldWidthPx = width === undefined ? undefined : width * WEB_CELL_WIDTH;
  if (isDesktopWeb) {
    const isForm = variant === "form";
    return (
      <Box
        flexDirection={isForm ? "column" : "row"}
        alignItems={isForm ? undefined : "center"}
        gap={isForm ? undefined : 1}
        style={isForm ? FORM_FIELD_STYLE : undefined}
        id={idPrefix ? `${idPrefix}:select` : undefined}
      >
        {showLabel && (isForm ? (
          <Box height={1}>
            <Text fg={emphasized ? colors.textBright : colors.textDim} style={FORM_LABEL_STYLE}>{label}</Text>
          </Box>
        ) : <Text fg={colors.textMuted}>{label}</Text>)}
        <SelectField
          label={label}
          variant={isForm ? "field" : variant}
          width={fieldWidthPx}
          selectRef={(element) => { selectFieldRef.current = element; }}
          onFocus={onFocus}
          value={value}
          options={options.map((option) => ({
            value: option.value,
            label: optionLabel(option, language),
            group: option.group,
            disabled: option.disabled,
          }))}
          disabled={disabled}
          onChange={selectValue}
        />
      </Box>
    );
  }

  // The terminal draws a form select as it draws an inline one.
  if (variant === "field" || variant === "well") {
    const valueLabel = current ? optionShort(current, language) ?? optionLabel(current, language) : "";
    const fieldName = language === "zh-CN" ? zhOnlyText(label, language) : label;
    const fieldLabel = showLabel ? `${fieldName}: ${valueLabel}` : valueLabel || fieldName;
    return <Button label={fieldLabel} displayLabel={language === "zh-CN" || current?.translate === false ? fieldLabel : undefined} width={width} variant={variant === "well" ? "quiet" : undefined} active={emphasized} disabled={disabled} onPress={openDialog} stopPropagation />;
  }

  return (
    <Box
      id={idPrefix ? `${idPrefix}:select` : undefined}
      height={1}
      flexDirection="row"
      cursor={disabled ? "default" : "pointer"}
      onMouseDown={openDialog}
    >
      {showLabel && <Text fg={colors.textMuted} selectable={false} onMouseDown={openDialog}>{`${label} `}</Text>}
      <Text
        fg={disabled ? colors.textMuted : emphasized ? colors.textBright : colors.text}
        attributes={emphasized ? TextAttributes.BOLD : undefined}
        selectable={false}
        onMouseDown={openDialog}
      >
        {current ? optionShort(current, language) ?? optionLabel(current, language) : ""}
      </Text>
    </Box>
  );
}
