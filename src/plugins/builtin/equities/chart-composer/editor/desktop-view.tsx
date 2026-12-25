import { type ReactNode } from "react";
import { Box, Text } from "../../../../../ui";
import { Button, Checkbox } from "../../../../../components/ui";
import { SelectField } from "../../../../../components/ui/select-field";
import { colors } from "../../../../../theme/colors";
import { ChartColorChoice } from "../../../../../components/chart/composite/color-choice";
import { useAppLanguage } from "../../../../../i18n/react";
import { chartText } from "../chart-display";
import {
  SERIES_EDITOR_AUTO_COLOR,
  type SeriesEditorActionModel,
  type SeriesEditorFieldId,
  type SeriesEditorFieldModel,
} from "./model";

function DesktopEditorField({
  label,
  children,
  width = "calc(50% - 6px)",
}: {
  label: string;
  children: ReactNode;
  width?: string;
}) {
  return (
    <Box flexDirection="column" width={width} minWidth="220px" style={{ gap: "var(--gloom-space-xs)" }}>
      <Text fg={colors.textDim} style={{ fontWeight: "var(--gloom-weight-bold)" }}>{label}</Text>
      {children}
    </Box>
  );
}

const SECURITY_FIELD_ORDER: SeriesEditorFieldId[] = [
  "style",
  "color",
  "transform",
  "axis",
  "period",
  "timing",
  "panel",
  "scale",
  "visibility",
];

const NON_SECURITY_FIELD_ORDER: SeriesEditorFieldId[] = [
  "style",
  "color",
  "transform",
  "axis",
  "visibility",
  "panel",
  "scale",
];

export function DesktopSeriesEditorFields({ fields }: { fields: SeriesEditorFieldModel[] }) {
  const language = useAppLanguage();
  const fieldById = new Map(fields.map((field) => [field.id, field]));
  const isSecurity = fieldById.has("period");
  const orderedFields = (isSecurity ? SECURITY_FIELD_ORDER : NON_SECURITY_FIELD_ORDER)
    .map((id) => fieldById.get(id))
    .filter((field): field is SeriesEditorFieldModel => !!field);

  return (
    <Box
      flexDirection="row"
      flexWrap="wrap"
      width="100%"
      style={{ columnGap: 12, rowGap: 10 }}
    >
      {orderedFields.map((field) => {
        const select = field.kind === "panel" || (field.kind !== "visibility" && field.kind !== "color") ? (
          <SelectField
            label={field.label}
            value={field.value}
            options={field.options}
            width="100%"
            onChange={field.onChange}
          />
        ) : null;
        return (
          <DesktopEditorField
            key={field.id}
            label={field.label}
            width={field.id === "visibility" && isSecurity ? "100%" : undefined}
          >
            {field.kind === "visibility" ? (
              <Box height="28px" justifyContent="center">
                <Checkbox
                  label={chartText("Show series", language)}
                  checked={field.value === "shown"}
                  variant="desktop"
                  onChange={(checked) => field.onChange(checked ? "shown" : "hidden")}
                />
              </Box>
            ) : field.kind === "color" ? (
              <ChartColorChoice
                label={field.label}
                value={field.value === SERIES_EDITOR_AUTO_COLOR ? undefined : field.value}
                onChange={(color) => field.onChange(color ?? SERIES_EDITOR_AUTO_COLOR)}
              />
            ) : field.kind === "panel" ? (
              <Box flexDirection="row" width="100%" style={{ gap: 6 }}>
                <Box flexGrow={1} minWidth={0}>{select}</Box>
                <Button label={chartText("New Panel", language)} shortcut="N" onPress={field.onAddPanel} />
              </Box>
            ) : select}
          </DesktopEditorField>
        );
      })}
    </Box>
  );
}

function renderActionGroup(actions: SeriesEditorActionModel[]) {
  return (
    <Box flexDirection="row" style={{ gap: 6 }}>
      {actions.map((action) => (
        <Button
          key={action.id}
          label={action.label}
          shortcut={action.shortcut}
          variant={action.variant}
          disabled={action.disabled}
          onPress={action.onPress}
        />
      ))}
    </Box>
  );
}

export function DesktopSeriesEditorActions({ actions }: { actions: SeriesEditorActionModel[] }) {
  return (
    <Box flexDirection="row" gap={1} width="100%" style={{ gap: 6, paddingTop: 2 }}>
      {renderActionGroup(actions.filter((action) => action.group === "series"))}
      <Box flexGrow={1} />
      {renderActionGroup(actions.filter((action) => action.group === "confirm"))}
    </Box>
  );
}
