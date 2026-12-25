import { Box, Text, type InputRenderable } from "../ui";
import { useEffect, useRef, useState } from "react";
import { type PromptContext } from "../ui/dialog";
import type { WizardStep } from "../types/plugin";
import { colors } from "../theme/colors";
import { DialogFrame, TextField } from "./ui";
import { t, tf } from "../i18n";
import { useAppLanguage } from "../i18n/react";

export function PaneTemplateInputStep({
  resolve,
  dismiss,
  step,
}: PromptContext<string> & { step: WizardStep }) {
  const language = useAppLanguage();
  const inputRef = useRef<InputRenderable>(null);
  const [value, setValue] = useState(step.defaultValue ?? "");
  const zh = language === "zh-CN";

  useEffect(() => {
    inputRef.current?.focus?.();
  }, []);

  return (
    <DialogFrame
      title={step.label}
      onClose={dismiss}
      footer={step.defaultValue
        ? zh ? tf("Press Enter to use {value}", { value: step.defaultValue }) : `Press Enter to use ${step.defaultValue}`
        : step.required === false
          ? zh ? t("Enter to keep the default") : "Enter to keep the default"
          : zh ? t("Enter to continue") : "Enter to continue"}
      desktopFooter={{
        keys: [{
          key: "Enter",
          label: step.defaultValue
            ? zh ? tf("use {value}", { value: step.defaultValue }) : `use ${step.defaultValue}`
            : step.required === false ? zh ? t("keep the default") : "keep the default" : zh ? t("continue") : "continue",
        }],
      }}
    >
      <Box flexDirection="column">
        {step.body?.map((line, index) => (
          <Box key={`${step.key}:${index}`} height={1}>
            <Text fg={colors.textDim}>{line ? t(line) : " "}</Text>
          </Box>
        ))}
        <Box height={1} />
        <TextField
          inputRef={inputRef}
          value={value}
          placeholder={step.placeholder ? t(step.placeholder) : ""}
          type={step.type === "password" ? "password" : "text"}
          focused
          onChange={setValue}
          onSubmit={(submittedValue) => {
            const submitted = submittedValue.trim() || step.defaultValue || "";
            if (submitted || step.required === false) resolve(submitted);
          }}
        />
      </Box>
    </DialogFrame>
  );
}
