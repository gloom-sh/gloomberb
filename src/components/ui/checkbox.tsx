import { useThemeColors } from "../../theme/theme-context";
import { type ComponentType } from "react";
import { Box, Text, TextAttributes, useUiHost, type HostCheckboxProps } from "../../ui";
import { hoverBg } from "../../theme/colors";
import { useRemoteUiNode } from "../../remote/semantic-tree";
import { useFocusOwningPane } from "../../state/app/context";

export type CheckboxProps = HostCheckboxProps;

export function Checkbox({
  label,
  displayLabel,
  checked,
  onChange,
  disabled = false,
  active = false,
  description,
  width,
  variant = "default",
  flush = false,
}: CheckboxProps) {
  const colors = useThemeColors();
  const focusOwningPane = useFocusOwningPane();
  useRemoteUiNode({
    role: "checkbox",
    label,
    disabled,
    actions: {
      toggle: () => {
        if (!disabled) onChange?.(!checked);
      },
      press: () => {
        if (!disabled) onChange?.(!checked);
      },
    },
    metadata: { checked, active, variant },
  });

  const HostCheckbox = useUiHost().Checkbox as ComponentType<CheckboxProps> | undefined;
  if (HostCheckbox) {
    return (
      <HostCheckbox
        label={label}
        displayLabel={displayLabel}
        checked={checked}
        onChange={onChange}
        disabled={disabled}
        active={active}
        description={description}
        width={width}
        variant={variant}
      />
    );
  }

  const marker = checked ? "\u2713" : " ";
  const visibleLabel = displayLabel ?? label;
  const fg = disabled ? colors.textMuted : active ? colors.textBright : colors.text;
  // Under the label, as the desktop sets it: past the marker and the room for the ring's mark.
  const descriptionIndent = flush ? 4 : 6;
  const descriptionWidth = typeof width === "number" ? Math.max(20, width - descriptionIndent) : 28;
  return (
    <Box
      flexDirection="column"
      width={width}
      backgroundColor={active && !disabled ? hoverBg(colors) : undefined}
      cursor={disabled ? "default" : "pointer"}
      onMouseDown={(event?: { preventDefault?: () => void; stopPropagation?: () => void }) => {
        event?.preventDefault?.();
        event?.stopPropagation?.();
        focusOwningPane();
        if (!disabled) onChange?.(!checked);
      }}
    >
      <Text fg={fg} attributes={active ? TextAttributes.BOLD : 0}>
        {`${flush ? "" : active ? "> " : "  "}[${marker}] ${visibleLabel}`}
      </Text>
      {description ? (
        <Box paddingLeft={descriptionIndent}>
          <Text fg={colors.textMuted} wrapText width={descriptionWidth}>
            {description}
          </Text>
        </Box>
      ) : null}
    </Box>
  );
}
