import { displayWidth } from "../../../../../utils/format";
import { Box, Text } from "../../../../../ui";
import { colors } from "../../../../../theme/colors";
import { zoneScaleColumnValue } from "../defs";
import { zoneScaleGeometry, type ZoneScaleProps } from "./model";

interface Cell {
  char: string;
  color: string;
}

function chunkRow(row: readonly Cell[]): Array<{ text: string; color: string }> {
  const chunks: Array<{ text: string; color: string }> = [];
  for (const cell of row) {
    const last = chunks[chunks.length - 1];
    if (last && last.color === cell.color) last.text += cell.char;
    else chunks.push({ text: cell.char, color: cell.color });
  }
  return chunks;
}

function blankRow(width: number): Cell[] {
  return Array.from({ length: width }, () => ({ char: " ", color: colors.textDim }));
}

function placeText(row: Cell[], label: string, start: number, color: string): void {
  let column = start;
  for (const char of label) {
    const size = displayWidth(char);
    if (column + size > row.length) break;
    if (column >= 0) {
      row[column] = { char, color };
      for (let i = 1; i < size; i++) row[column + i] = { char: "", color };
    }
    column += size;
  }
}

export function TerminalZoneColorScale({ indicator, value, width, markerColor }: ZoneScaleProps) {
  const scaleWidth = Math.max(12, width);
  const geometry = zoneScaleGeometry(indicator, value, scaleWidth);
  const marker = Math.round(geometry.markerFraction * (scaleWidth - 1));

  const bar: Cell[] = [];
  for (let column = 0; column < scaleWidth; column += 1) {
    const columnValue = zoneScaleColumnValue(indicator, column, scaleWidth);
    const band = geometry.bands.find((entry) => columnValue >= entry.from && columnValue < entry.to)
      ?? geometry.bands[geometry.bands.length - 1]!;
    bar.push({
      char: column === marker ? "●" : "━",
      color: column === marker ? markerColor : band.color,
    });
  }

  const captions = blankRow(scaleWidth);
  if (geometry.leftLabel) placeText(captions, geometry.leftLabel, 0, colors.textDim);
  if (geometry.rightLabel) {
    placeText(captions, geometry.rightLabel, scaleWidth - displayWidth(geometry.rightLabel), colors.textDim);
  }
  const fairBand = geometry.bands.find((band) => band.id === "fair");
  if (geometry.fairLabel && fairBand) {
    const center = Math.round(
      ((fairBand.startFraction + fairBand.endFraction) / 2) * (scaleWidth - 1),
    );
    const start = center - Math.floor((displayWidth(geometry.fairLabel) - 1) / 2);
    const overStart = scaleWidth - displayWidth(geometry.rightLabel);
    if (start >= displayWidth(geometry.leftLabel) + 1 && start + displayWidth(geometry.fairLabel) <= overStart - 1) {
      placeText(captions, geometry.fairLabel, start, colors.textDim);
    }
  }

  const ticks = blankRow(scaleWidth);
  for (const tick of geometry.ticks) {
    const center = Math.round(tick.fraction * (scaleWidth - 1));
    const start = Math.max(
      0,
      Math.min(scaleWidth - tick.label.length, center - Math.floor((tick.label.length - 1) / 2)),
    );
    const isReference = indicator.reference != null
      && tick.label === indicator.formatValue(indicator.reference.value);
    placeText(ticks, tick.label, start, isReference ? colors.textMuted : colors.textDim);
  }

  const rows: Array<{ id: string; cells: Cell[] }> = [];
  if (geometry.leftLabel || geometry.rightLabel) rows.push({ id: "caption", cells: captions });
  rows.push({ id: "bar", cells: bar });
  rows.push({ id: "tick", cells: ticks });

  return (
    <Box flexDirection="column" width={scaleWidth} gap={0}>
      {rows.map((row) => (
        <Box key={row.id} flexDirection="row" height={1} overflow="hidden">
          {chunkRow(row.cells).map((chunk, index) => (
            <Text key={`${row.id}:${index}`} fg={chunk.color}>{chunk.text}</Text>
          ))}
        </Box>
      ))}
    </Box>
  );
}
