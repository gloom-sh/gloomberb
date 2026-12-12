import { describe, expect, test } from "bun:test";
import {
  buildSurface3DScene, DEFAULT_SURFACE3D_CAMERA, hitTestSurface3D, placeSurface3DReadout, projectSurface3D, surface3DViewport,
  type Surface3DInput, type Surface3DRect,
} from "./model";
import { renderSurface3DSoftware, surface3DColorBarGeometry, surface3DPointerPixel } from "./software";

const ROWS = 6, COLUMNS = 9;
const input: Surface3DInput = {
  values: Array.from({ length: ROWS }, (_, row) => Array.from({ length: COLUMNS }, (_, column) => 0.2 + 0.01 * Math.abs(column - 4) + 0.005 * row)),
  columnPositions: Array.from({ length: COLUMNS }, (_, column) => column / (COLUMNS - 1)),
  rowPositions: Array.from({ length: ROWS }, (_, row) => row / (ROWS - 1)),
  zMin: 0.15, zMax: 0.35,
  xTicks: [{ position: 0, label: "10P" }, { position: 0.5, label: "ATM" }, { position: 1, label: "10C" }],
  yTicks: [{ position: 0, label: "1W" }, { position: 1, label: "1Y" }],
  zTicks: [{ value: 0.2, label: "20%" }, { value: 0.3, label: "30%" }],
  titles: { x: "DELTA", y: "EXPIRY", z: "IMPLIED VOL" },
  readout: ["16 Jan (34D) · K 452.3 (25P) · IV 21.4%", "16 Jan · K 452.3 · IV 21.4%", "IV 21.4%"],
};
const colors = { bg: "#000000", grid: "#333333", axis: "#666666", accent: "#cccccc", ridge: "#ffd27a", crosshair: "#ffffff" };
const overlap = (a: Surface3DRect, b: Surface3DRect) =>
  Math.min(a.x + a.width, b.x + b.width) > Math.max(a.x, b.x) && Math.min(a.y + a.height, b.y + b.height) > Math.max(a.y, b.y);
const within = (box: Surface3DRect, width: number, height: number) =>
  box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= height;

describe("pointer to surface node", () => {
  const scene = buildSurface3DScene(input, 5);
  const viewport = surface3DViewport(900, 600, DEFAULT_SURFACE3D_CAMERA, scene.top, 0.1);
  const at = (row: number, column: number) => projectSurface3D(scene.nodes.find((node) => node.row === row && node.column === column)!, viewport);

  test("a pointer anywhere over the sheet picks the node it is nearest, as a click and a hover both do", () => {
    for (const node of scene.nodes) {
      const point = at(node.row, node.column);
      expect(hitTestSurface3D(scene, viewport, point.x, point.y)).toEqual({ row: node.row, column: node.column });
    }
    // Inside a grid cell, leaning towards one corner: that corner, even where the cell is wider than the base radius.
    const corners = [at(2, 3), at(2, 4), at(3, 3), at(3, 4)];
    const middle = { x: corners.reduce((sum, point) => sum + point.x, 0) / 4, y: corners.reduce((sum, point) => sum + point.y, 0) / 4 };
    const leaning = { x: middle.x + (corners[3]!.x - middle.x) * 0.2, y: middle.y + (corners[3]!.y - middle.y) * 0.2 };
    expect(hitTestSurface3D(scene, viewport, leaning.x, leaning.y, 4)).toEqual({ row: 3, column: 4 });
  });

  test("a pointer just past the sheet's edge still finds the edge node; one well off the sheet finds none", () => {
    const edge = at(0, 8), inner = at(0, 7);
    const outward = { x: edge.x - inner.x, y: edge.y - inner.y };
    expect(hitTestSurface3D(scene, viewport, edge.x + outward.x * 0.4, edge.y + outward.y * 0.4, 4)).toEqual({ row: 0, column: 8 });
    expect(hitTestSurface3D(scene, viewport, edge.x + outward.x * 3, edge.y + outward.y * 3, 4)).toBeNull();
    expect(hitTestSurface3D(scene, viewport, 2, 2)).toBeNull();
  });

  test("a terminal pointer reads the middle of its cell, or its exact pixel where the terminal reports pixels", () => {
    const cells = { width: 10, height: 5 }, bitmap = { width: 80, height: 90 };
    expect(surface3DPointerPixel({ cellX: 3, cellY: 2, pixelX: null, pixelY: null, hasPixelPrecision: false }, cells, bitmap)).toEqual({ x: 28, y: 45 });
    expect(surface3DPointerPixel({ cellX: 0, cellY: 4, pixelX: null, pixelY: null, hasPixelPrecision: false }, cells, bitmap)).toEqual({ x: 4, y: 81 });
    expect(surface3DPointerPixel({ cellX: 9, cellY: 0, pixelX: 79, pixelY: 0, hasPixelPrecision: true }, cells, bitmap)).toEqual({ x: 79, y: 0 });
  });
});

describe("selected point readout placement", () => {
  const variants = [{ text: "long", width: 200 }, { text: "short", width: 60 }];
  const request = (anchor: { x: number; y: number }, obstacles: Surface3DRect[] = [], bounds = { width: 600, height: 400 }) =>
    placeSurface3DReadout({ anchor, variants, height: 16, bounds, inset: 4, gap: { x: 10, y: 8 }, obstacles });

  test("sits up and to the right of the point, clear of its marker", () => {
    expect(request({ x: 200, y: 200 })).toEqual({ x: 210, y: 176, width: 200, height: 16, text: "long", side: "right", above: true });
  });

  test("flips to the left near the right edge, below near the top, and both in the top-right corner, always inside", () => {
    expect(request({ x: 500, y: 200 })).toMatchObject({ side: "left", above: true, x: 290, text: "long" });
    expect(request({ x: 200, y: 20 })).toMatchObject({ side: "right", above: false, y: 28, text: "long" });
    const corner = request({ x: 590, y: 10 })!;
    expect(corner).toMatchObject({ side: "left", above: false, text: "long" });
    expect(within(corner, 600, 400)).toBe(true);
  });

  test("moves to another side rather than cover an axis label", () => {
    const tick = { x: 350, y: 170, width: 40, height: 12 };
    const placed = request({ x: 300, y: 200 }, [tick])!;
    expect(overlap(placed, tick)).toBe(false);
    expect(placed).toMatchObject({ side: "left", above: true, text: "long" });
  });

  test("a narrow chart shows the shorter text; with no clear side it stays inside and off the marker", () => {
    expect(request({ x: 100, y: 200 }, [], { width: 180, height: 400 })).toMatchObject({ text: "short", side: "right" });
    const walls = [{ x: 0, y: 0, width: 600, height: 195 }, { x: 0, y: 205, width: 600, height: 195 }];
    const crowded = request({ x: 590, y: 200 }, walls)!;
    expect(crowded.text).toBe("short");
    expect(within(crowded, 600, 400)).toBe(true);
    expect(overlap(crowded, { x: 580, y: 192, width: 20, height: 16 })).toBe(false);
  });

  test("the terminal bitmap keeps every node's readout inside the chart and off the axis labels and colour bar", () => {
    for (const [width, height] of [[960, 640], [420, 360]] as const) {
      for (const camera of [DEFAULT_SURFACE3D_CAMERA, { azimuth: 0.9, elevation: 0.3, zoom: 1.6 }]) {
        for (let row = 0; row < ROWS; row += 1) for (let column = 0; column < COLUMNS; column += 1) {
          const scene = buildSurface3DScene({ ...input, selected: { row, column } }, 2);
          const render = renderSurface3DSoftware(scene, width, height, colors, camera, { quality: "draft", reserveRight: width >= 600 ? 0.1 : 0 });
          const readout = render.readout!;
          expect(within(readout, width, height)).toBe(true);
          const crowded = render.labels.filter((label) => overlap(readout, { x: label.x, y: label.y, width: (label.text.length * 6 - 1) * render.fontScale, height: 7 * render.fontScale }));
          expect(crowded.map((label) => label.text)).toEqual([]);
          const bar = surface3DColorBarGeometry(width, height, width >= 600 ? 0.1 : 0, render.fontScale);
          if (width >= 600) expect(overlap(readout, { x: bar.x, y: bar.top, width: bar.width, height: bar.bottom - bar.top })).toBe(false);
        }
      }
    }
  });
});
