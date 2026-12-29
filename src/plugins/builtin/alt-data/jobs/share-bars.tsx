import { COUNTRY_FLAG_CELLS, CountryFlagLead } from "../../../../components/ui/country-flag";
import { RatioBar } from "../../../../components/ui/ratio-bar";
import { Box, Text, TextAttributes, useUiCapabilities } from "../../../../ui";
import { colors } from "../../../../theme/colors";
import { formatNumber } from "../../../../utils/format";
import { ClippedText } from "../../../../components/ui/display";
import type { ShareBarRow } from "./model";
import { formatShare } from "./model";

/**
 * Horizontal share bars: label, bar sized against the largest row, count and
 * share, and the 30-day change when the history reaches back that far.
 */

export interface ShareBarsProps {
  rows: ShareBarRow[];
  width: number;
  color?: string;
  /** Show the 30d delta column when any row has one. */
  showDelta?: boolean;
  /** Rows are countries: the desktop and the web lead each with its flag. */
  flags?: boolean;
}

const COUNT_WIDTH = 6;
const SHARE_WIDTH = 5;
const DELTA_WIDTH = 6;

function labelWidthFor(width: number): number {
  return Math.max(8, Math.min(18, Math.floor(width * 0.28)));
}

function deltaText(delta: number | null): string {
  if (delta == null || delta === 0) return "";
  return `${delta > 0 ? "+" : ""}${formatNumber(delta, 0)}`;
}

function deltaColor(delta: number | null): string {
  if (delta == null || delta === 0) return colors.textDim;
  return delta > 0 ? colors.marketUp : colors.marketDown;
}

export function ShareBars({ rows, width, color = colors.borderFocused, showDelta = false, flags = false }: ShareBarsProps) {
  const desktop = useUiCapabilities().nativePaneChrome === true;
  const flagged = flags && desktop;
  const hasDelta = showDelta && rows.some((row) => row.delta != null && row.delta !== 0);
  const labelWidth = labelWidthFor(width) + (flagged ? COUNTRY_FLAG_CELLS : 0);
  const trailing = COUNT_WIDTH + SHARE_WIDTH + (hasDelta ? DELTA_WIDTH + 1 : 0) + 2;
  const barWidth = Math.max(4, width - labelWidth - trailing - 2);

  return (
    <Box flexDirection="column" width={width} data-gloom-ui="share-bars">
      {rows.map((row) => (
        <Box key={row.key} flexDirection="row" height={1} alignItems="center">
          {/* The terminal leaves the label's last cell as the gap; the desktop pads it and cuts the label in CSS. */}
          <Box width={labelWidth} flexShrink={0} overflow="hidden" flexDirection="row" alignItems="center" {...(desktop ? { paddingRight: 1 } : {})}>
            {flagged ? <CountryFlagLead value={row.key === "rest" ? null : row.label} reserve /> : null}
            <ClippedText fg={row.key === "rest" ? colors.textDim : colors.text} text={row.label} width={labelWidth - 1 - (flagged ? COUNTRY_FLAG_CELLS : 0)} />
          </Box>
          <RatioBar ratio={row.ratio} width={barWidth} color={color} track />
          {/* Figures sit at the right of their columns, whose first cell is the gap before them. A Box is a column, so the row is what right-aligns. */}
          <Box width={COUNT_WIDTH + 1} flexShrink={0} flexDirection="row" justifyContent="flex-end">
            <Text fg={colors.textBright} attributes={TextAttributes.BOLD}>{formatNumber(row.count, 0)}</Text>
          </Box>
          <Box width={SHARE_WIDTH + 1} flexShrink={0} flexDirection="row" justifyContent="flex-end">
            <Text fg={colors.textDim}>{formatShare(row.share)}</Text>
          </Box>
          {hasDelta ? (
            <Box width={DELTA_WIDTH + 1} flexShrink={0} flexDirection="row" justifyContent="flex-end">
              <Text fg={deltaColor(row.delta)}>{deltaText(row.delta)}</Text>
            </Box>
          ) : null}
        </Box>
      ))}
    </Box>
  );
}
