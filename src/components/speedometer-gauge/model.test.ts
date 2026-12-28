import { expect, test } from "bun:test";
import { fearGreedGaugeSegments } from "../../plugins/builtin/markets/fear-greed/format";
import { colors } from "../../theme/colors";
import { displayWidth } from "../../utils/format";
import { compactSegmentLabel, DESKTOP_GAUGE, desktopGaugeLabel } from "./model";
import { renderLabelRow } from "./terminal";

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

test("the terminal dial's captions keep to its row and never run together, in wide characters too", () => {
  const zones = (low: string, high: string, shortLow?: string, shortHigh?: string) => [
    { from: 0, to: 50, label: low, shortLabel: shortLow, color: "#111111" },
    { from: 50, to: 75, label: "中性", color: "#222222" },
    { from: 75, to: 100, label: high, shortLabel: shortHigh, color: "#333333" },
  ];
  const wide = zones("很低温度", "很高温度", "低温", "高温");
  const words = zones("VERY LOW", "VERY HIGH");
  const row = (width: number, segments: typeof wide) => renderLabelRow(width, 0, 100, segments);
  for (const segments of [wide, words, zones("很低温度", "很高温度")]) {
    const captions = segments.flatMap(({ label, shortLabel }) => [label, shortLabel, label.split(" ").at(-1)]);
    for (let width = 9; width <= 50; width++) {
      const chunks = row(width, segments);
      expect(displayWidth(chunks.map((chunk) => chunk.text).join(""))).toBe(width);
      // A caption is one whole coloured run, with a blank one before the next caption.
      chunks.forEach((chunk, index) => {
        if (!chunk.color) return;
        expect(captions).toContain(chunk.text);
        expect(chunks[index - 1]?.color).toBeUndefined();
      });
    }
  }
  const shown = (width: number, segments: typeof wide) => row(width, segments).filter((chunk) => chunk.color).map((chunk) => chunk.text);
  expect([shown(14, wide), shown(18, wide)]).toEqual([["低温", "高温"], ["很低温度", "很高温度"]]);
  expect([shown(14, words), shown(18, words)]).toEqual([["LOW", "HIGH"], ["VERY LOW", "VERY HIGH"]]);
});
