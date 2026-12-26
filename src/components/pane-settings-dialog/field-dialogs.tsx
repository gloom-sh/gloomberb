import { useKeybindings } from "../../app/keybindings";
import { Box, Text, useUiCapabilities } from "../../ui";
import { t } from "../../i18n";
import { type AlertContext, type PromptContext, useDialogKeyboard } from "../../ui/dialog";
import { useEffect, useRef, useState } from "react";
import type {
  PaneSettingField,
  PaneSettingSecretPrompt,
  PaneSettingTextField,
} from "../../types/plugin";
import { colors } from "../../theme/colors";
import { Button, DialogFrame, MultiSelectDialogContent, TextField } from "../ui";
import { listCursorMove } from "../ui/list-view";
import { DesktopDialogSurface, desktopText } from "./desktop";
import { TuiDialogList, useTuiDialogListRows } from "./tui";
import { coerceSelectedPaneSettingValues, isSpaceKey } from "./value";
import { logFailure } from "../../utils/log-failure";
import { localizedUiError } from "../../utils/ui-error-text";
import { useAppLanguage } from "../../i18n/react";

type SelectPaneSettingField = Extract<PaneSettingField, { type: "select" }>;
type MultiSelectPaneSettingField = Extract<PaneSettingField, { type: "multi-select" | "ordered-multi-select" }>;

interface SelectFieldDialogProps extends AlertContext {
  translate?: boolean;
  field: SelectPaneSettingField;
  currentValue: unknown;
  onApply: (value: string) => Promise<void>;
}

interface TextFieldDialogProps extends AlertContext {
  field: PaneSettingTextField;
  currentValue: unknown;
  onApply: (value: string) => Promise<void>;
}

function useSelectFieldDialogController({
  dismiss,
  field,
  currentValue,
  onApply,
}: SelectFieldDialogProps) {
  const navigation = useKeybindings();
  const initialIndex = Math.max(0, field.options.findIndex((option) => option.value === currentValue));
  const [selectedIndex, setSelectedIndex] = useState(initialIndex);
  const pageSize = useTuiDialogListRows() - 1;

  const applyOption = (value: string) => {
    void onApply(value).then(() => dismiss()).catch(logFailure("pane-settings-dialog.field-dialogs", "Apply pane setting choice failed"));
  };

  useDialogKeyboard((event) => {
    event.stopPropagation();
    const move = listCursorMove(event, pageSize, navigation);
    if (move) setSelectedIndex((index) => move(field.options, index));
    else if (event.name === "escape") dismiss();
    else if (event.name === "enter" || event.name === "return" || isSpaceKey(event)) {
      const option = field.options[selectedIndex];
      if (!option) return;
      applyOption(option.value);
    }
  });

  return { selectedIndex, setSelectedIndex, applyOption };
}

export function TuiSelectFieldDialog(props: SelectFieldDialogProps) {
  const { field, translate = true } = props;
  const { selectedIndex, setSelectedIndex, applyOption } = useSelectFieldDialogController(props);

  const literalDescription = !translate && field.options[selectedIndex]?.description;
  return (
    <DialogFrame title={field.label} translateTitle={translate}>
      <TuiDialogList
        items={field.options.map((option) => ({
          id: option.value,
          label: option.label,
          translate,
          description: translate ? option.description : undefined,
        }))}
        selectedIndex={selectedIndex}
        bgColor={colors.commandBg}
        onSelect={setSelectedIndex}
        onActivate={(item) => {
          applyOption(item.id);
        }}
      />
      {literalDescription && (
        <Box marginTop={1}><Text fg={colors.textDim}>{"    "}{literalDescription}</Text></Box>
      )}
    </DialogFrame>
  );
}

function useTextFieldDialogController({
  dismiss,
  currentValue,
  onApply,
}: TextFieldDialogProps) {
  const [value, setValue] = useState(typeof currentValue === "string" ? currentValue : "");
  const [error, setError] = useState<{ message?: string } | null>(null);
  const inputRef = useRef<any>(null);

  useEffect(() => {
    inputRef.current?.focus?.();
  }, []);

  useDialogKeyboard((event) => {
    if (event.name === "escape") {
      event.stopPropagation();
      dismiss();
    }
  }, { allowEditable: true });

  const submit = async () => {
    try {
      setError(null);
      await onApply(value);
      dismiss();
    } catch (err) {
      setError(err instanceof Error ? { message: err.message } : {});
    }
  };

  return { value, setValue, error, inputRef, submit };
}

export function TextFieldDialog(props: TextFieldDialogProps) {
  useAppLanguage();
  const isDesktop = useUiCapabilities().nativePaneChrome === true;
  const { dismiss, field } = props;
  const { value, setValue, error, inputRef, submit } = useTextFieldDialogController(props);
  const message = error && (error.message === undefined
    ? t("Could not save this value.")
    : localizedUiError(error.message));
  const body = (
    <Box flexDirection="column" gap={1}>
      <TextField
        inputRef={inputRef}
        value={value}
        placeholder={field.placeholder && t(field.placeholder)}
        focused
        width={isDesktop ? 56 : undefined}
        onChange={setValue}
        onSubmit={() => { void submit(); }}
      />
      {message && (isDesktop
        ? <Text fg={colors.negative} wrapText style={desktopText()}>{message}</Text>
        : <Box height={1}><Text fg={colors.negative}>{message}</Text></Box>)}
      {!isDesktop && field.description && (
        <Box height={1}><Text fg={colors.textDim}>{t(field.description)}</Text></Box>
      )}
      {isDesktop ? (
        <Box flexDirection="row" justifyContent="flex-end" style={{ marginTop: 12 }}>
          <Button label={t("Save")} variant="primary" onPress={() => { void submit(); }} />
        </Box>
      ) : (
        <Box flexDirection="row" gap={1}>
          <Button label={t("Apply")} variant="primary" onPress={() => { void submit(); }} />
          <Button label={t("Cancel")} variant="ghost" onPress={dismiss} />
        </Box>
      )}
    </Box>
  );
  return isDesktop
    ? <DesktopDialogSurface title={field.label} subtitle={field.description && t(field.description)} dismiss={dismiss}>{body}</DesktopDialogSurface>
    : <DialogFrame title={field.label}>{body}</DialogFrame>;
}

/**
 * The masked field an action's `promptSecret` opens: Enter or Save hands the secret to the action, Esc drops it. The
 * value lives in this dialog's state only, and the field draws a mask in its place.
 */
export function SecretFieldDialog({
  dismiss,
  resolve,
  prompt,
}: PromptContext<string> & { prompt: PaneSettingSecretPrompt }) {
  const isDesktop = useUiCapabilities().nativePaneChrome === true;
  const [value, setValue] = useState("");
  const inputRef = useRef<any>(null);

  useEffect(() => {
    inputRef.current?.focus?.();
  }, []);

  useDialogKeyboard((event) => {
    if (event.name === "escape") {
      event.stopPropagation();
      dismiss();
    }
  }, { allowEditable: true });

  // Nothing entered yet: Enter waits for it rather than closing.
  const submit = () => {
    const secret = value.trim();
    if (secret) resolve(secret);
  };

  const body = (
    <Box flexDirection="column" gap={1}>
      <TextField
        inputRef={inputRef}
        type="password"
        autoComplete="off"
        accessibleLabel={prompt.title}
        value={value}
        placeholder={prompt.placeholder}
        focused
        width={isDesktop ? 56 : undefined}
        onChange={setValue}
        onSubmit={submit}
      />
      {!isDesktop && prompt.description && (
        <Box height={1}><Text fg={colors.textDim}>{prompt.description}</Text></Box>
      )}
      {isDesktop ? (
        <Box flexDirection="row" justifyContent="flex-end" style={{ marginTop: 12 }}>
          <Button label={t("Save")} variant="primary" onPress={submit} />
        </Box>
      ) : (
        <Box flexDirection="row" gap={1}>
          <Button label={t("Save")} variant="primary" onPress={submit} />
          <Button label={t("Cancel")} variant="ghost" onPress={dismiss} />
        </Box>
      )}
    </Box>
  );
  return isDesktop
    ? <DesktopDialogSurface title={prompt.title} subtitle={prompt.description} dismiss={dismiss}>{body}</DesktopDialogSurface>
    : <DialogFrame title={prompt.title}>{body}</DialogFrame>;
}

export function MultiSelectFieldDialog({
  translate,
  dismiss,
  dialogId,
  field,
  currentValue,
  onApply,
}: AlertContext & {
  translate?: boolean;
  field: MultiSelectPaneSettingField;
  currentValue: unknown;
  onApply: (value: string[]) => Promise<void>;
}) {
  return (
    <MultiSelectDialogContent
      dismiss={dismiss}
      dialogId={dialogId}
      title={field.label}
      translateTitle={translate}
      options={field.options}
      selectedValues={coerceSelectedPaneSettingValues(currentValue)}
      onChange={onApply}
      ordered={field.type === "ordered-multi-select"}
      searchable={field.searchable}
    />
  );
}
