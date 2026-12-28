import { t } from "../../i18n";
import { useThemeColors } from "../../theme/theme-context";
import { Box, Text, TextAttributes, useUiCapabilities } from "../../ui";
import { usePaneCapture } from "../layout/pane/capture-status";

export interface TableExampleColumn {
  label: string;
  width: number;
  align?: "left" | "right";
}

/** Fades with each row, so it reads as a sketch of the pane and never as its data. */
const ROW_OPACITY = [0.6, 0.42, 0.26, 0.14];

/**
 * What an empty pane will look like once it is filled: a few made-up rows, faint and under the word Example.
 * Drawn on the desktop and the web alone, hidden from a screen reader and left out of every picture and report of
 * the pane, where made-up figures could pass for the reader's own.
 */
export function TableExample({ columns, rows }: { columns: readonly TableExampleColumn[]; rows: readonly (readonly string[])[] }) {
  const colors = useThemeColors();
  const { nativePaneChrome } = useUiCapabilities();
  const captured = usePaneCapture();
  if (!nativePaneChrome || captured) return null;
  const line = (cells: readonly string[], color: string, attributes: number, opacity: number, key: string) => (
    <Box key={key} flexDirection="row" gap={2} height={1} style={{ opacity }}>
      {cells.map((cell, index) => (
        <Text key={columns[index]!.label} fg={color} attributes={attributes}
          style={{ flex: "none", width: `${columns[index]!.width}ch`, textAlign: columns[index]!.align ?? "left" }}>
          {cell}
        </Text>
      ))}
    </Box>
  );
  return (
    <Box flexDirection="column" aria-hidden="true" data-gloom-role="table-example" overflow="hidden"
      style={{ marginTop: "var(--gloom-space-lg)", userSelect: "none", pointerEvents: "none" }}>
      <Box height={1}><Text fg={colors.textMuted}>{t("Example")}</Text></Box>
      {line(columns.map((column) => t(column.label).toUpperCase()), colors.textMuted, TextAttributes.BOLD, 1, "head")}
      {rows.slice(0, ROW_OPACITY.length).map((row, index) => line(row, colors.text, TextAttributes.NONE, ROW_OPACITY[index]!, row[0]!))}
    </Box>
  );
}
