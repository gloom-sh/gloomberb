import { expect, test } from "bun:test";
import { fearGreedGaugeSegments } from "../../plugins/builtin/markets/fear-greed/format";
import { colors } from "../../theme/colors";
import { compactSegmentLabel, DESKTOP_GAUGE, desktopGaugeLabel } from "./model";

test("every FNG segment label on the desktop gauge sits clear of the arc and inside the drawing", () => {
  const { centerX, centerY, arcRadius, arcStroke, labelFontSize } = DESKTOP_GAUGE;
  const outerEdge = arcRadius + arcStroke / 2;
  // A monospace cell is 0.6em wide; the box is the label's cells, a line high.
  const charWidth = labelFontSize * 0.6;
  for (const segment of fearGreedGaugeSegments(colors)) {
    const label = desktopGaugeLabel(segment, 0, 100);
    const width = compactSegmentLabel(segment).length * charWidth;
    const left = label.textAnchor === "end" ? label.x - width : label.textAnchor === "middle" ? label.x - width / 2 : label.x;
    const top = label.dominantBaseline === "auto" ? label.y - labelFontSize : label.y - labelFontSize / 2;
    // The box's point nearest the gauge's centre is outside the arc: no letter on it ("EXT FEAR" crossed the red arc).
    const nearestX = Math.min(Math.max(centerX, left), left + width);
    const nearestY = Math.min(Math.max(centerY, top), top + labelFontSize);
    expect(Math.hypot(nearestX - centerX, nearestY - centerY)).toBeGreaterThan(outerEdge + 2);
    expect(left).toBeGreaterThanOrEqual(0);
    expect(left + width).toBeLessThanOrEqual(520);
    expect(top).toBeGreaterThanOrEqual(0);
  }
});
