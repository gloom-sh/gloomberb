import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { blendHex, contrastRatio } from "./color-utils";
import {
  commandBarAccentText,
  commandBarBadgeText,
  commandBarBg,
  commandBarHeadingText,
  commandBarHoverBg,
  commandBarInputBg,
  commandBarMatchText,
  commandBarPanelBg,
  commandBarSelectedBg,
  commandBarSelectedText,
  commandBarSubtleText,
  commandBarText,
  floatingPaneTitleBg,
  getCurrentThemeId,
  getThemeColors,
  hoverBg,
  inactiveSelectedBg,
  inactiveSelectedText,
  paneBg,
  paneTitleBg,
  paneTitleText,
  placeholderText,
  syncTheme,
} from "./colors";
import { chosenThemeId, getThemeIds, matchSystemThemes, pickTheme, themeAppearance, themeForAppearance } from "./themes";
import { ThemeProvider } from "./theme-context";
import { filledButtonForeground, paneTitleTone } from "./tone-contrast";
import { surfaceRaisedColour, themeCssVariables } from "./ui-tokens";
import { buttonPalette } from "../renderers/dom/desktop/control-styles";
import { WebBox } from "../renderers/dom/host/box";
import { WebImageSurface } from "../renderers/dom/host/image-surface";
import { WebText } from "../renderers/dom/host/text";
import { createOpenTuiTestHarness } from "../renderers/opentui/test-utils";
import { UiHostProvider, type RendererHost, type UiHost } from "../ui/host";
import { getTickerBadgeText, tickerBadgeColors } from "../components/ticker/badge/format";
import { HeatTreemapSurface } from "../components/metric-treemap/heat-surface";
import type { MetricTreemapItem } from "../components/metric-treemap/layout";
import type { MetricTreemapScene } from "../components/metric-treemap/scene";
import { domHeatTileLayout, terminalHeatTileLayout } from "../components/metric-treemap/heat-tiles";

const AA_MIN = 4.5;

describe("theme accessibility contrast across all derived surfaces", () => {
  test("every theme keeps all text roles, buttons, command bar, pills, and titles >= 4.5:1 on every derived surface", () => {
    const failures: string[] = [];
    const check = (label: string, fg: string, bg: string) => {
      const ratio = contrastRatio(fg, bg);
      if (!Number.isFinite(ratio) || ratio < AA_MIN) {
        failures.push(`${label}: ${fg} on ${bg} = ${Number.isFinite(ratio) ? `${ratio.toFixed(2)}:1` : String(ratio)} (< ${AA_MIN}:1)`);
      }
    };

    for (const id of getThemeIds()) {
      const p = getThemeColors(id);
      const bodySurfaces: Array<[string, string]> = [
        ["bg", p.bg],
        ["panel", p.panel],
        ["paneBg", paneBg(true, p)],
        ["surfaceRaised", surfaceRaisedColour(p)],
        ["hoverBg", hoverBg(p)],
      ];
      const textRoles: Array<[string, string]> = [
        ["text", p.text],
        ["textBright", p.textBright],
        ["textDim", p.textDim],
        ["textMuted", p.textMuted],
        ["positive", p.positive],
        ["negative", p.negative],
        ["warning", p.warning],
        ["neutral", p.neutral],
        ["borderFocused", p.borderFocused],
      ];
      for (const [role, fg] of textRoles) {
        for (const [surfaceName, bg] of bodySurfaces) {
          check(`${id} ${role} on ${surfaceName}`, fg, bg);
        }
      }

      check(`${id} headerText on header`, p.headerText, p.header);
      check(`${id} selectedText on selected`, p.selectedText, p.selected);
      for (const [toneName, fg] of [
        ["selectedPositive", p.selectedPositive!],
        ["selectedNegative", p.selectedNegative!],
        ["selectedWarning", p.selectedWarning!],
        ["selectedNeutral", p.selectedNeutral!],
      ] as const) {
        check(`${id} ${toneName} on selected`, fg, p.selected);
      }

      const inactiveBg = inactiveSelectedBg(p);
      for (const [role, fg] of textRoles) {
        check(`${id} inactiveSelectedText(${role})`, inactiveSelectedText(fg, p), inactiveBg);
      }

      for (const focused of [true, false]) {
        for (const floating of [true, false]) {
          const titleBg = floating ? floatingPaneTitleBg(focused, p) : paneTitleBg(focused, p);
          const tag = `${floating ? "floating" : "docked"}:${focused ? "focused" : "unfocused"}`;
          check(`${id} paneTitleText(${tag})`, paneTitleText(focused, floating, p), titleBg);
          for (const [toneName, tone] of [
            ["positive", p.positive],
            ["negative", p.negative],
            ["warning", p.warning],
            ["neutral", p.neutral],
          ] as const) {
            check(`${id} paneTitleTone(${toneName}, ${tag})`, paneTitleTone(tone, focused, floating, p), titleBg);
          }
        }
      }

      // Primary, danger, and semantic filled buttons (both terminal helper and desktop buttonPalette)
      for (const [name, fill] of [
        ["primary", p.borderFocused],
        ["danger", p.negative],
        ["tone:positive", p.positive],
        ["tone:warning", p.warning],
        ["tone:neutral", p.neutral],
      ] as const) {
        check(`${id} terminal button(${name})`, filledButtonForeground(fill, p), fill);
      }
      const primaryDesk = buttonPalette({ variant: "primary" }, p);
      check(`${id} desktop button(primary)`, primaryDesk.fg, primaryDesk.bg);
      const dangerDesk = buttonPalette({ variant: "danger" }, p);
      check(`${id} desktop button(danger)`, dangerDesk.fg, dangerDesk.bg);
      for (const tone of ["positive", "negative", "warning", "neutral"] as const) {
        const toneDesk = buttonPalette({ variant: "primary", tone }, p);
        check(`${id} desktop button(tone:${tone})`, toneDesk.fg, toneDesk.bg);
      }

      // Ticker badge pills on tone tint and hover surfaces
      for (const [toneName, tone] of [
        ["positive", p.positive],
        ["negative", p.negative],
        ["warning", p.warning],
        ["neutral", p.neutral],
        ["borderFocused", p.borderFocused],
        ["textMuted", p.textMuted],
      ] as const) {
        const rest = tickerBadgeColors(tone, false, p);
        check(`${id} tickerBadge(${toneName}, rest)`, rest.fg, rest.bg);
        const hov = tickerBadgeColors(tone, true, p);
        check(`${id} tickerBadge(${toneName}, hover)`, hov.fg, hov.bg);
      }

      // Command bar derived surfaces
      const cbBg = commandBarBg(p);
      const cbPanel = commandBarPanelBg(p);
      const cbInput = commandBarInputBg(p);
      const cbHover = commandBarHoverBg(p);
      const cbSel = commandBarSelectedBg(p);
      for (const [sName, sBg] of [["bg", cbBg], ["panel", cbPanel], ["input", cbInput], ["hover", cbHover]] as const) {
        check(`${id} commandBarText on ${sName}`, commandBarText(p), sBg);
        check(`${id} commandBarSubtleText on ${sName}`, commandBarSubtleText(p), sBg);
      }
      for (const [sName, sBg] of [["bg", cbBg], ["panel", cbPanel]] as const) {
        check(`${id} commandBarHeadingText on ${sName}`, commandBarHeadingText(p), sBg);
        check(`${id} commandBarAccentText on ${sName}`, commandBarAccentText(p), sBg);
      }
      for (const [sName, sBg] of [["bg", cbBg], ["panel", cbPanel], ["hover", cbHover], ["selected", cbSel]] as const) {
        check(`${id} commandBarMatchText on ${sName}`, commandBarMatchText(p), sBg);
        for (const badgeTone of ["command", "instrument", "document", "assist"] as const) {
          check(`${id} commandBarBadgeText(${badgeTone}) on ${sName}`, commandBarBadgeText(badgeTone, p), sBg);
        }
      }
      check(`${id} commandBarSelectedText on selected`, commandBarSelectedText(p), cbSel);

      // The raised style's wells, and the light or shade over its bars and buttons where their text sits.
      const raised = Object.fromEntries(themeCssVariables(p));
      const under = (surface: string, name: string) => {
        const [, colour, alpha] = raised[name]!.match(/(#[0-9a-f]{6})([0-9a-f]{2})/)!;
        return blendHex(surface, colour!, Number.parseInt(alpha!, 16) / 255);
      };
      for (const [role, fg] of [["textBright", p.textBright], ["textMuted", p.textMuted]] as const) {
        check(`${id} ${role} on well`, fg, raised["--gloom-well"]!);
      }
      for (const [bar, surface, fg] of [
        ["header", p.header, p.headerText],
        ["focused title", paneTitleBg(true, p), paneTitleText(true, false, p)],
        ["title", paneTitleBg(false, p), paneTitleText(false, false, p)],
        ["floating title", floatingPaneTitleBg(false, p), paneTitleText(false, true, p)],
      ] as const) check(`${id} ${bar} text under the sheen`, fg, under(surface, "--gloom-sheen"));
      check(`${id} raised button(secondary)`, p.text, under(p.panel, "--gloom-lit-strong"));

      // Placeholders
      for (const [sName, sBg] of [["bg", p.bg], ["panel", p.panel], ["commandBarInput", cbInput]] as const) {
        check(`${id} placeholderText on ${sName}`, placeholderText(p, sBg), sBg);
      }
    }

    expect(failures).toEqual([]);
  });

  test("every theme keeps bright, body, dim and muted text as four levels", () => {
    const level = (color: string, p: ReturnType<typeof getThemeColors>) => contrastRatio(color, p.bg);
    // High contrast lifts every level toward white, so its steps are measured less strictly than the rest.
    const flat = getThemeIds().filter((id) => {
      const p = getThemeColors(id);
      return level(p.textBright, p) < level(p.text, p)
        || level(p.text, p) < level(p.textDim, p) * 1.1
        || level(p.textDim, p) < level(p.textMuted, p) * 1.15;
    });
    expect(flat).toEqual([]);
  });

  test("matching the system keeps one theme for each look, and picking one the system does not have ends it", () => {
    const matching = matchSystemThemes({ theme: "gruvbox" }, true, "dark");
    expect(matching.systemThemes).toEqual({ dark: "gruvbox", light: "gruvbox-light" });
    expect(chosenThemeId(matching, "light")).toBe("gruvbox-light");
    // Nothing says what the system looks like: the saved theme stands.
    expect(chosenThemeId(matching, null)).toBe("gruvbox");
    const night = pickTheme(matching, "tokyo", "dark");
    expect(night.systemThemes).toEqual({ dark: "tokyo", light: "gruvbox-light" });
    expect(pickTheme(night, "paper", "dark")).toEqual({ theme: "paper" });
    // Turning it off keeps what is on screen.
    expect(matchSystemThemes(night, false, "light")).toEqual({ theme: "gruvbox-light" });
    for (const id of getThemeIds()) {
      expect(themeForAppearance(id, themeAppearance(id))).toBe(id);
      expect(themeAppearance(themeForAppearance(id, "light"))).toBe("light");
      expect(themeAppearance(themeForAppearance(id, "dark"))).toBe("dark");
    }
  });

  test("non-finite contrast ratios are caught rather than silently passing", () => {
    const fails = (ratio: number) => !Number.isFinite(ratio) || ratio < AA_MIN;
    expect(fails(Number.NaN)).toBe(true);
    expect(fails(Number.POSITIVE_INFINITY)).toBe(true);
    expect(fails(contrastRatio("not-a-color", "#ffffff"))).toBe(true);
    expect(fails(contrastRatio("#000000", "#ffffff"))).toBe(false);
  });

  test("heatmap tiles expose direction without relying on colour alone on both terminal and desktop", () => {
    const terminal = (width: number, height: number, label: string, value: string, move: number, loneMarks = true) =>
      terminalHeatTileLayout(width, height, label, value, move, null, loneMarks);
    const dom = (width: number, height: number, label: string, value: string, move: number, loneMarks = true) =>
      domHeatTileLayout(width, height, label, value, move, loneMarks);
    expect(terminal(10, 3, "NVDA", "+2.4%", 2.4).lines).toEqual(["NVDA", "+2.4%"]);
    expect(terminal(11, 1, "NVDA", "+2.4%", 2.4).lines).toEqual(["NVDA +2.4%"]);
    expect(terminal(4, 2, "NVDA", "+12.4%", 12.4).lines).toEqual(["NVDA", "\u25b2"]);
    expect(terminal(5, 1, "OXY", "-1.8%", -1.8).lines).toEqual(["OXY \u25bc"]);
    expect(terminal(4, 1, "OXY", "-1.8%", -1.8).lines).toEqual(["OXY\u25bc"]);
    expect(terminal(4, 1, "NVDA", "+2.4%", 2.4).lines).toEqual(["\u25b2"]);
    expect(terminal(2, 1, "NVDA", "-1.8%", -1.8).lines).toEqual(["\u25bc"]);

    // Desktop 26x26 px (inner 25x25): NVDA fits horizontally, NVDA▲ does not, so stacked NVDA over ▲ renders.
    const square26 = dom(25, 25, "NVDA", "+2.4%", 2.4);
    expect(square26.tier).toBe("ticker-mark");
    expect(square26.ticker).toBe("NVDA");
    expect(square26.mark).toBe("\u25b2");
    // Wide short desktop tile fits inline NVDA▼.
    const wideShort = dom(44, 16, "NVDA", "-1.8%", -1.8);
    expect(wideShort.tier).toBe("ticker");
    expect(wideShort.ticker).toBe("NVDA\u25bc");
    // Short narrow tile where neither inline NVDA▲ nor stacked NVDA+▲ fits falls back to standalone ▲.
    const tight = dom(25, 15, "NVDA", "+2.4%", 2.4);
    expect(tight.tier).toBe("mark");
    expect(tight.mark).toBe("\u25b2");
    // Only a theme that needs the arrow draws one alone: any other keeps the name, or the colour by itself.
    expect(terminal(4, 1, "NVDA", "+2.4%", 2.4, false).lines).toEqual(["NVDA"]);
    expect(terminal(2, 1, "NVDA", "-1.8%", -1.8, false).lines).toEqual([]);
    expect(dom(25, 15, "NVDA", "+2.4%", 2.4, false)).toMatchObject({ tier: "ticker", ticker: "NVDA" });
    expect(dom(12, 12, "NVDA", "+2.4%", 2.4, false).tier).toBe("none");
    expect(dom(25, 25, "NVDA", "+2.4%", 2.4, false).tier).toBe("ticker-mark");
    // Flat tile keeps bare ticker without spurious arrow.
    const flat = dom(25, 25, "NVDA", "0.0%", 0);
    expect(flat.tier).toBe("ticker");
    expect(flat.ticker).toBe("NVDA");
    expect(flat.mark).toBe("");
  });

  test("rendered desktop HeatTreemapSurface emits non-colour direction cues on small tiles", () => {
    const previousTheme = getCurrentThemeId();
    const ui = {
      kind: "desktop-web",
      capabilities: { nativePaneChrome: true },
      Box: WebBox,
      Text: WebText,
      ImageSurface: WebImageSurface,
    } as unknown as UiHost;
    const items: MetricTreemapItem<string>[] = [
      { id: "nvda", label: "NVDA", weight: 100, colorValue: 2.4, primaryText: "+2.4%", data: "NVDA" },
      { id: "oxy", label: "OXY", weight: 80, colorValue: -1.8, primaryText: "-1.8%", data: "OXY" },
      { id: "meta", label: "META", weight: 60, colorValue: -3.1, primaryText: "-3.1%", data: "META" },
      { id: "brk", label: "BRK", weight: 50, colorValue: 0, primaryText: "0.0%", data: "BRK" },
      { id: "aapl", label: "AAPL", weight: 200, colorValue: 1.9, primaryText: "+1.9%", data: "AAPL" },
      { id: "tall", label: "N78", weight: 70, colorValue: 2.1, primaryText: "+2.1%", data: "N78" },
    ];
    // Narrow desktop canvas (400px < 600px => gap = 0.5px, so 26x26 px tile has 25x25 px inner box).
    const scene: MetricTreemapScene<string> = {
      width: 400,
      height: 200,
      headers: [],
      other: null,
      tiles: [
        // 26x26 px positive tile: renders stacked NVDA + ▲.
        { item: items[0]!, x: 0, y: 0, width: 26, height: 26 },
        // 45x17 px negative tile: renders inline OXY▼.
        { item: items[1]!, x: 26, y: 0, width: 45, height: 17 },
        // 26x16 px tight negative tile: renders standalone ▼.
        { item: items[2]!, x: 71, y: 0, width: 26, height: 16 },
        // 26x26 px flat tile: renders bare BRK with no arrow.
        { item: items[3]!, x: 97, y: 0, width: 26, height: 26 },
        // 120x80 px full tile: renders AAPL + +1.9%.
        { item: items[4]!, x: 123, y: 0, width: 120, height: 80 },
        // 18x32 px tall positive tile: renders vertical N78 with upright counter-rotated ▲.
        { item: items[5]!, x: 243, y: 0, width: 18, height: 32 },
      ],
    };
    try {
      const html = renderToStaticMarkup(
        createElement(
          UiHostProvider,
          { ui, renderer: {} as RendererHost },
          createElement(
            ThemeProvider,
            { themeId: "colorblind-light" },
            createElement(HeatTreemapSurface<string>, {
              scene,
              resizing: false,
              items,
              width: 50,
              height: 12,
              selectedId: null,
              onSelect: () => {},
            }),
          ),
        ),
      );
      const doc = new Window().document;
      doc.body.innerHTML = html;
      const tiles = Array.from(doc.querySelectorAll('[data-gloom-role="heat-tile"]'));
      expect(tiles).toHaveLength(6);
      const tileTexts = tiles.map((tile) =>
        Array.from(tile.querySelectorAll(":scope > span, :scope > div > span"), (span) => span.textContent?.trim() ?? "").filter(Boolean),
      );
      expect(tileTexts).toEqual([
        ["NVDA", "\u25b2"],
        ["OXY\u25bc"],
        ["\u25bc"],
        ["BRK"],
        ["AAPL", "+1.9%"],
        ["N78\u25b2"],
      ]);
      // Tall tile counter-rotates its arrow so ▲ points up inside the 180deg-flipped vertical label.
      const tallMark = tiles[5]?.querySelector("span span");
      expect(tallMark?.textContent?.trim()).toBe("\u25b2");
      expect(tallMark?.getAttribute("style") ?? "").toContain("rotate(180deg)");
    } finally {
      syncTheme(previousTheme);
    }
  });

  const tui = createOpenTuiTestHarness({ width: 62, height: 4 });

  test("grouped heat tiles keep direction in DOM order (including rotated full move on tall 28x55 px tile)", () => {
    const previousTheme = getCurrentThemeId();
    const tallRotated = domHeatTileLayout(28, 55, "Tech", "+2.4%", 2.4, true);
    expect(tallRotated.tier).toBe("full");
    expect(tallRotated.vertical).toBe(true);
    expect(tallRotated.ticker).toBe("Tech");

    const member: MetricTreemapItem<string> = {
      id: "nvda",
      label: "NVDA",
      weight: 100,
      colorValue: 2.4,
      primaryText: "+2.4%",
      group: "Technology",
      data: "NVDA",
    };
    const makeGroupTile = (id: string, x: number, y: number, width: number, height: number) => ({
      item: {
        id,
        label: "Technology",
        shortLabel: "Tech",
        weight: 100,
        group: "Technology",
        data: "Technology",
      },
      members: [member],
      x,
      y,
      width,
      height,
    });
    const domUi = {
      kind: "desktop-web",
      capabilities: { nativePaneChrome: true },
      Box: WebBox,
      Text: WebText,
      ImageSurface: WebImageSurface,
    } as unknown as UiHost;
    // Narrow desktop canvas (400px < 600px => gap = 0.5px, so outer w/h minus 1px = inner w/h).
    const domScene: MetricTreemapScene<string> = {
      width: 400,
      height: 120,
      headers: [],
      other: null,
      tiles: [
        // 110x42 px (inner 109x41): full label + move -> Technology / +2.4%.
        makeGroupTile("group:tech-full", 0, 0, 110, 42),
        // 50x42 px (inner 49x41): short label + move -> Tech / +2.4%.
        makeGroupTile("group:tech-short-move", 110, 0, 50, 42),
        // 29x56 px (inner 28x55): tall tile rotates to fit full numeric move -> Tech / +2.4% (not Tech▲).
        makeGroupTile("group:tech-tall-rotated", 160, 0, 29, 56),
        // 59x17 px (inner 58x16): short label + arrow -> Tech▲ (never collapses to bare ▲).
        makeGroupTile("group:tech-short-arrow", 189, 0, 59, 17),
        // 22x17 px (inner 21x16): arrow alone -> ▲.
        makeGroupTile("group:tech-arrow", 248, 0, 22, 17),
      ],
    };
    try {
      const domHtml = renderToStaticMarkup(
        createElement(
          UiHostProvider,
          { ui: domUi, renderer: {} as RendererHost },
          createElement(
            ThemeProvider,
            { themeId: "colorblind-light" },
            createElement(HeatTreemapSurface<string>, {
              scene: domScene,
              resizing: false,
              items: [member],
              width: 50,
              height: 8,
              selectedId: null,
              onSelect: () => {},
            }),
          ),
        ),
      );
      const domDoc = new Window().document;
      domDoc.body.innerHTML = domHtml;
      const domTiles = Array.from(domDoc.querySelectorAll('[data-gloom-role="heat-tile"]')).map((tile) => ({
        texts: Array.from(tile.querySelectorAll(":scope > span, :scope > div > span"), (span) => span.textContent?.trim() ?? "").filter(Boolean),
        vertical: (tile.querySelector(":scope > div")?.getAttribute("style") ?? "").includes("vertical-rl"),
      }));
      expect(domTiles).toEqual([
        { texts: ["Technology", "+2.4%"], vertical: false },
        { texts: ["Tech", "+2.4%"], vertical: false },
        { texts: ["Tech", "+2.4%"], vertical: true },
        { texts: ["Tech\u25b2"], vertical: false },
        { texts: ["\u25b2"], vertical: false },
      ]);
    } finally {
      syncTheme(previousTheme);
    }
  });

  test("grouped heat tiles render through OpenTUI with direction in order: full+move, short+move, short+arrow, arrow alone", async () => {
    const previousTheme = getCurrentThemeId();
    const member: MetricTreemapItem<string> = {
      id: "nvda",
      label: "NVDA",
      weight: 100,
      colorValue: 2.4,
      primaryText: "+2.4%",
      group: "Technology",
      data: "NVDA",
    };
    const makeGroupTile = (id: string, x: number, y: number, width: number, height: number) => ({
      item: {
        id,
        label: "Technology",
        shortLabel: "Tech",
        weight: 100,
        group: "Technology",
        data: "Technology",
      },
      members: [member],
      x,
      y,
      width,
      height,
    });
    // TerminalHeatTile subtracts a 1-cell right gutter when width >= 3 (so outer width = inner width + 1).
    const terminalScene: MetricTreemapScene<string> = {
      width: 60,
      height: 4,
      headers: [],
      other: null,
      tiles: [
        // 17x1 outer (16x1 inner): full label + move -> Technology +2.4%.
        makeGroupTile("group:term-full-move", 0, 0, 17, 1),
        // 11x1 outer (10x1 inner): short label + move -> Tech +2.4% (never bare Technology).
        makeGroupTile("group:term-short-move", 17, 0, 11, 1),
        // 7x1 outer (6x1 inner): short label + arrow -> Tech ▲.
        makeGroupTile("group:term-short-arrow-spaced", 28, 0, 7, 1),
        // 6x1 outer (5x1 inner): short label + arrow -> Tech▲.
        makeGroupTile("group:term-short-arrow-tight", 35, 0, 6, 1),
        // 5x1 outer (4x1 inner): arrow alone -> ▲ (never bare Tech without direction).
        makeGroupTile("group:term-arrow", 41, 0, 5, 1),
      ],
    };
    try {
      await tui.render(
        createElement(
          ThemeProvider,
          { themeId: "colorblind-light" },
          createElement(HeatTreemapSurface<string>, {
            scene: terminalScene,
            resizing: false,
            items: [member],
            width: 62,
            height: 4,
            selectedId: null,
            onSelect: () => {},
          }),
        ),
        { width: 62, height: 4 },
      );
      const frame = await tui.waitForFrameToContain("Tech +2.4%");
      // TerminalHeatTreemap adds paddingX={1}, so tile x=0 starts at column 1.
      const row0 = frame.split("\n")[0] ?? "";
      expect(row0.slice(1, 17)).toBe("Technology +2.4%");
      expect(row0.slice(18, 28)).toBe("Tech +2.4%");
      expect(row0.slice(29, 35)).toBe("Tech \u25b2");
      expect(row0.slice(36, 41)).toBe("Tech\u25b2");
      expect(row0.slice(42, 46).trim()).toBe("\u25b2");
    } finally {
      syncTheme(previousTheme);
    }
  });

  test("one-row terminal tiles try the bare numeric move before arrow or bare ticker for suffixed and delayed/null-colour quotes", async () => {
    const previousTheme = getCurrentThemeId();
    const makeTile = (
      id: string,
      x: number,
      y: number,
      width: number,
      item: Omit<MetricTreemapItem<string>, "id" | "weight" | "data">,
    ) => ({
      item: {
        id,
        weight: 100,
        data: id,
        ...item,
      },
      x,
      y,
      width,
      height: 1,
    });
    // TerminalHeatTile subtracts a 1-cell right gutter when width >= 3 (so outer width = inner width + 1).
    const terminalScene: MetricTreemapScene<string> = {
      width: 60,
      height: 4,
      headers: [],
      other: null,
      tiles: [
        // Row 0: suffixed after-hours moves ("+2.4% AH").
        // 11x1 outer (10x1 drawable): drops "AH" suffix and fits "AAPL +2.4%" instead of "AAPL ▲".
        makeTile("ah-tight", 0, 0, 11, { label: "AAPL", primaryText: "+2.4%", primaryTextSuffix: "AH", colorValue: 2.4 }),
        // 14x1 outer (13x1 drawable): keeps the suffix when "AAPL +2.4% AH" fits.
        makeTile("ah-wide", 11, 0, 14, { label: "AAPL", primaryText: "+2.4%", primaryTextSuffix: "AH", colorValue: 2.4 }),
        // 11x1 outer (10x1 drawable) grouped tile: ranks short label with bare move -> "Tech +2.4%".
        makeTile("ah-group", 25, 0, 11, { label: "Technology", shortLabel: "Tech", primaryText: "+2.4%", primaryTextSuffix: "AH", colorValue: 2.4 }),
        // 10x1 outer (9x1 drawable): neither suffixed nor bare numeric move fits -> falls back to "AAPL ▲".
        makeTile("ah-arrow", 36, 0, 10, { label: "AAPL", primaryText: "+2.4%", primaryTextSuffix: "AH", colorValue: 2.4 }),
        // Row 1: delayed quotes with null colour value ("+2.4% ◷", colorValue: null).
        // 11x1 outer (10x1 drawable): drops "◷" suffix and renders "AAPL +2.4%" instead of bare "AAPL".
        makeTile("delayed-tight", 0, 1, 11, { label: "AAPL", primaryText: "+2.4%", primaryTextSuffix: "\u25f7", colorValue: null }),
        // 13x1 outer (12x1 drawable): keeps delayed mark when "AAPL +2.4% ◷" fits.
        makeTile("delayed-wide", 11, 1, 13, { label: "AAPL", primaryText: "+2.4%", primaryTextSuffix: "\u25f7", colorValue: null }),
        // 11x1 outer (10x1 drawable) grouped delayed tile: picks short label with move -> "Tech +2.4%", never bare "Technology".
        makeTile("delayed-group", 24, 1, 11, { label: "Technology", shortLabel: "Tech", primaryText: "+2.4%", primaryTextSuffix: "\u25f7", colorValue: null }),
      ],
    };
    try {
      await tui.render(
        createElement(
          ThemeProvider,
          { themeId: "colorblind-light" },
          createElement(HeatTreemapSurface<string>, {
            scene: terminalScene,
            resizing: false,
            items: terminalScene.tiles.map((tile) => tile.item),
            width: 62,
            height: 4,
            selectedId: null,
            onSelect: () => {},
          }),
        ),
        { width: 62, height: 4 },
      );
      const frame = await tui.waitForFrameToContain("AAPL +2.4% AH");
      // TerminalHeatTreemap adds paddingX={1}, so tile x=0 starts at column 1.
      const lines = frame.split("\n");
      const row0 = lines[0] ?? "";
      const row1 = lines[1] ?? "";
      expect(row0.slice(1, 11)).toBe("AAPL +2.4%");
      expect(row0.slice(12, 25)).toBe("AAPL +2.4% AH");
      expect(row0.slice(26, 36)).toBe("Tech +2.4%");
      expect(row0.slice(37, 46).trim()).toBe("AAPL \u25b2");
      expect(row1.slice(1, 11)).toBe("AAPL +2.4%");
      expect(row1.slice(12, 24)).toBe("AAPL +2.4% \u25f7");
      expect(row1.slice(25, 35)).toBe("Tech +2.4%");
    } finally {
      syncTheme(previousTheme);
    }
  });

  test("live ticker badges include a non-colour direction cue when narrow and stay bare when liveQuote is false", () => {
    const quote = { symbol: "M", price: 15.2, change: -0.14, changePercent: -0.9 } as any;
    expect(getTickerBadgeText({ symbol: "M", status: "ready", quote, liveQuote: false, maxTextWidth: 10 })).toBe("M");
    expect(getTickerBadgeText({ symbol: "NVDA", status: "ready", quote, liveQuote: true, maxTextWidth: 12 })).toBe("NVDA -0.9%");
    expect(getTickerBadgeText({ symbol: "NVDA", status: "ready", quote, liveQuote: true, maxTextWidth: 5 })).toBe("NVDA\u25bc");
    expect(getTickerBadgeText({ symbol: "NVDA", status: "ready", quote, liveQuote: true, maxTextWidth: 4 })).toBe("NVDA");
    // Closed venues do not attach undated weekend day-change pills, while explicit move spans still render.
    const closedQuote = { symbol: "MBG:XETRA", price: 54.1, change: 0.38, changePercent: 0.7, marketState: "CLOSED" } as any;
    expect(getTickerBadgeText({ symbol: "MBG:XETRA", status: "ready", quote: closedQuote, liveQuote: true, maxTextWidth: 20 })).toBe("MBG:XETRA");
    expect(getTickerBadgeText({ symbol: "MBG:XETRA", status: "ready", quote: closedQuote, liveQuote: true, maxTextWidth: 20, move: 1.4 })).toBe("MBG:XETRA +1.4%");
  });
});
