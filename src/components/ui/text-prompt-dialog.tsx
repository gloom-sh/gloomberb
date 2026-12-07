import { useEffect, useRef, useState } from "react";
import { Box, Text, Textarea, useUiCapabilities, type InputRenderable, type TextareaRenderable } from "../../ui";
import { t } from "../../i18n";
import { type DialogApi, type DialogSize, useDialogKeyboard, type PromptContext } from "../../ui/dialog";
import { useThemeColors } from "../../theme/theme-context";
import { logFailure } from "../../utils/log-failure";
import { placeholderText } from "../../theme/colors";
import { Button } from "./button";
import { DialogActions } from "./dialog-actions";
import { FRAMED_TEXTAREA_DESKTOP_STYLE, TextField } from "./fields";
import { DialogFrame, fitDialogWidth } from "./frame";

export interface TextPromptDialogProps extends PromptContext<string> {
  title: string;
  /** Lines above the field; an empty string is a blank line. */
  body?: string[];
  /** Label above the field. */
  label?: string;
  initialValue?: string;
  signal?: AbortSignal;
  placeholder?: string;
  /** The primary button. */
  confirmLabel?: string;
  /** Sentences rather than a name: a taller field where Shift+Enter breaks a line. */
  multiline?: boolean;
  /** Lines the multiline field shows. */
  rows?: number;
  /** Empty is an answer (clearing a value) rather than nothing to save. */
  allowEmpty?: boolean;
  width?: number;
  /** The terminal's key line; the desktop shows the keys on the buttons. */
  footer?: string;
}

/** Asks for one line of text, or a few with `multiline`. */
export function TextPromptDialog({
  resolve,
  dismiss,
  title,
  body,
  label,
  initialValue = "",
  signal,
  placeholder,
  confirmLabel = "Save",
  multiline = false,
  rows = 3,
  allowEmpty = false,
  width = 72,
  footer,
}: TextPromptDialogProps) {
  const colors = useThemeColors();
  const { nativePaneChrome } = useUiCapabilities();
  const inputRef = useRef<InputRenderable | null>(null);
  const textareaRef = useRef<TextareaRenderable | null>(null);
  const [value, setValue] = useState(initialValue);

  useEffect(() => {
    if (signal?.aborted) dismiss();
    else signal?.addEventListener("abort", dismiss, { once: true });
    return () => signal?.removeEventListener("abort", dismiss);
  }, [dismiss, signal]);

  useEffect(() => {
    (multiline ? textareaRef.current : inputRef.current)?.focus?.();
  }, [multiline]);

  const current = () => {
    if (!multiline) return value;
    try {
      return textareaRef.current?.editBuffer.getText() ?? value;
    } catch {
      return value;
    }
  };
  // The one-line field submits the text it holds, which can be ahead of the
  // last render when Enter arrives with the typing (a paste, a fast typist).
  const submit = (text: string) => {
    if (signal?.aborted) return;
    const trimmed = text.trim();
    if (trimmed || allowEmpty) resolve(trimmed);
  };

  useDialogKeyboard((event) => {
    if (event.name !== "escape") return;
    event.stopPropagation();
    dismiss();
  }, { allowEditable: true });

  const shownPlaceholder = placeholder ? t(placeholder) : "";
  return (
    <DialogFrame title={title} footer={footer} desktopFooter={null}>
      <Box flexDirection="column" {...(nativePaneChrome ? { style: { width: fitDialogWidth(width) } } : { width })}>
        {body?.map((line, index) => (
          <Text key={index} fg={colors.textDim} wrapText width={nativePaneChrome ? undefined : width}>{line ? t(line) : " "}</Text>
        ))}
        {body && body.length > 0 && <Box height={1} />}
        {multiline ? (
          <Box height={rows + 2} border borderColor={colors.border} backgroundColor={colors.panel}>
            <Textarea
              ref={textareaRef}
              initialValue={initialValue}
              placeholder={shownPlaceholder}
              focused
              textColor={colors.text}
              placeholderColor={placeholderText(colors)}
              backgroundColor={colors.panel}
              flexGrow={1}
              wrapText
              {...(nativePaneChrome ? { style: FRAMED_TEXTAREA_DESKTOP_STYLE } : {})}
              keyBindings={[
                { name: "return", action: "submit" },
                { name: "linefeed", action: "submit" },
                { name: "return", shift: true, action: "newline" },
                { name: "linefeed", shift: true, action: "newline" },
              ]}
              onSubmit={() => submit(current())}
              onInput={setValue}
            />
          </Box>
        ) : (
          <TextField
            inputRef={inputRef}
            label={label ? t(label) : undefined}
            value={value}
            placeholder={shownPlaceholder}
            focused
            width={nativePaneChrome ? undefined : width}
            onChange={setValue}
            onSubmit={submit}
          />
        )}
        <Box height={1} />
        <DialogActions hints={multiline ? { keys: [{ key: "Shift+Enter", label: "newline" }] } : undefined}>
          {/* A textarea is read when it submits, so its button stays live. */}
          <Button label={confirmLabel} variant="primary" desktopShortcut="Enter" disabled={!multiline && !allowEmpty && !value.trim()} onPress={() => submit(current())} />
          <Button label="Cancel" variant="secondary" desktopShortcut="Esc" onPress={dismiss} />
        </DialogActions>
      </Box>
    </DialogFrame>
  );
}

export type TextPromptDialogOptions = Omit<TextPromptDialogProps, keyof PromptContext<string>> & {
  size?: DialogSize;
  closeOnClickOutside?: boolean;
  logSource?: string;
  logMessage?: string;
};

/** Opens a TextPromptDialog and resolves the entered text, or undefined when dismissed. */
export function textPromptDialog(
  dialog: DialogApi,
  { size, closeOnClickOutside, logSource = "ui.text-prompt-dialog", logMessage = "Open text prompt dialog failed", ...props }: TextPromptDialogOptions,
): Promise<string | undefined> {
  return dialog.prompt<string>({
    ...(size !== undefined ? { size } : {}),
    ...(closeOnClickOutside !== undefined ? { closeOnClickOutside } : {}),
    content: (context: PromptContext<string>) => <TextPromptDialog {...context} {...props} />,
  }).catch(logFailure(logSource, logMessage));
}
