import { type ReactNode } from "react";
import { Box, Text } from "../../../../../ui";
import { SegmentedControl } from "../../../../../components";
import { Button } from "../../../../../components/ui";
import { colors } from "../../../../../theme/colors";
import { ChartColorChoice } from "../../../../../components/chart/composite/color-choice";
import { useAppLanguage } from "../../../../../i18n/react";
import { chartText } from "../chart-display";
import {
  SERIES_EDITOR_AUTO_COLOR,
  type SeriesEditorActionModel,
  type SeriesEditorFieldModel,
  type SeriesEditorFocus,
} from "./model";

function TuiEditorField({
  label,
  focused,
  onFocus,
  children,
}: {
  label: string;
  focused: boolean;
  onFocus: () => void;
  children: ReactNode;
}) {
  return (
    <Box
      flexDirection="column"
      width="100%"
      overflow="hidden"
      onMouseDown={onFocus}
    >
      <Text fg={focused ? colors.textBright : colors.textDim}>
        {focused ? `› ${label}` : label}
      </Text>
      {children}
    </Box>
  );
}

export function OpenTuiSeriesEditorFields({
  fields,
  keyboardFocus,
  dialogId,
  onFocus,
}: {
  fields: SeriesEditorFieldModel[];
  keyboardFocus: SeriesEditorFocus;
  dialogId?: string;
  onFocus: (focus: SeriesEditorFocus) => void;
}) {
  const language = useAppLanguage();
  return (
    <>
      {fields.map((field) => {
        const focused = keyboardFocus === field.id;
        const segmented = field.kind !== "color" ? (
          <SegmentedControl
            options={field.options}
            value={field.value}
            onChange={field.onChange}
            focused={focused}
            allowEditable={focused}
            shortcutScope={dialogId}
            width="100%"
            wrap
          />
        ) : null;
        return (
          <TuiEditorField
            key={field.id}
            label={field.label}
            focused={focused}
            onFocus={() => onFocus(field.id)}
          >
            {field.kind === "color" ? (
              <ChartColorChoice
                label={field.label}
                value={field.value === SERIES_EDITOR_AUTO_COLOR ? undefined : field.value}
                onChange={(color) => field.onChange(color ?? SERIES_EDITOR_AUTO_COLOR)}
                focused={focused}
                allowEditable={focused}
                shortcutScope={dialogId}
              />
            ) : field.kind === "panel" ? (
              <Box flexDirection="row" width="100%" minWidth={0} gap={1} overflow="hidden">
                <Box flexGrow={1} minWidth={0} overflow="hidden">{segmented}</Box>
                <Button label={chartText("New Panel", language)} shortcut="N" onPress={field.onAddPanel} />
              </Box>
            ) : segmented}
          </TuiEditorField>
        );
      })}
    </>
  );
}

export function OpenTuiSeriesEditorActions({ actions }: { actions: SeriesEditorActionModel[] }) {
  // A narrow terminal wraps the row instead of clipping Save off its end.
  return (
    <Box flexDirection="row" flexWrap="wrap" gap={1} width="100%">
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
