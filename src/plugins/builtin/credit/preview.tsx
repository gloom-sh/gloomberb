import type { ChartTableChart, DataTableCell } from "../../../components";
import { useThemeColors } from "../../../theme/theme-context";
import { Box, Text } from "../../../ui";
import { useCloudPromptsActive } from "../../cloud-prompts";
import { lockedTableCell, UpgradeLabel } from "../../cloud-ui";

/** What a locked cell of a credit table draws; in the terminal the first row's name says what Pro adds. */
export function creditLockedCell({ desktop, label, text, short, dimColor, onUpgrade }: {
  desktop: boolean;
  /** Whether this is the first locked row's name. */
  label: boolean;
  /** `Upgrade to see 124 more issuers`, as a report reads it. */
  text: string;
  /** `Pro: 124 more`, which fits the narrowest first column. */
  short: string;
  dimColor: string;
  onUpgrade: () => void;
}): DataTableCell {
  return lockedTableCell({ desktop, isLabelCell: label, upgradeText: short, labelText: text, dimColor, onUpgrade, onMouseDown: onUpgrade });
}

function LockedHistory({ text, plain, width, height, onUpgrade }: { text: string; plain: string; width: number; height: number; onUpgrade: () => void }) {
  const colors = useThemeColors();
  const prompts = useCloudPromptsActive();
  return (
    <Box width={width} height={height} justifyContent="center" alignItems="center">
      {prompts ? <UpgradeLabel text={text} onPress={onUpgrade} role="credit-history-upgrade" /> : <Text fg={colors.textMuted}>{plain}</Text>}
    </Box>
  );
}

/** Enough to read as the chart's place, without pushing the rows a preview does show to the bottom of a tall pane. */
const LOCKED_BAND_ROWS = 7;

/** The chart band of a line whose history needs Pro: what an upgrade draws there, never a chart of one day. */
export function lockedHistoryChart(text: string, plain: string, onUpgrade: () => void): ChartTableChart & { render: NonNullable<ChartTableChart["render"]> } {
  return {
    empty: text,
    maxRows: LOCKED_BAND_ROWS,
    render: (size) => <LockedHistory text={text} plain={plain} onUpgrade={onUpgrade} {...size} />,
  };
}
