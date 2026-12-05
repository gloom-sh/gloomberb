import { describe, expect, test } from "bun:test";
import { contrastRatio } from "./color-utils";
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
  floatingPaneBg,
  floatingPaneTitleBg,
  getThemeColors,
  hoverBg,
  inactiveSelectedBg,
  inactiveSelectedText,
  paneBg,
  paneTitleBg,
  paneTitleText,
  placeholderText,
} from "./colors";
import { getThemeIds } from "./themes";
import { filledButtonForeground, paneTitleTone } from "./tone-contrast";
import { surfaceRaisedColour } from "./ui-tokens";
import { buttonPalette } from "../renderers/dom/desktop/control-styles";
import { getTickerBadgeText, tickerBadgeColors } from "../components/ticker/badge/format";
import { terminalHeatTileLines } from "../components/metric-treemap/heat-tiles";

const AA_MIN = 4.5;

describe("theme accessibility contrast across all derived surfaces", () => {
  test("every theme keeps all text roles, buttons, command bar, pills, and titles >= 4.5:1 on every derived surface", () => {
    const failures: string[] = [];
    const check = (label: string, fg: string, bg: string) => {
      const ratio = contrastRatio(fg, bg);
      if (ratio < AA_MIN) {
        failures.push(`${label}: ${fg} on ${bg} = ${ratio.toFixed(2)}:1 (< ${AA_MIN}:1)`);
      }
    };

    for (const id of getThemeIds()) {
      const p = getThemeColors(id);
      const bodySurfaces: Array<[string, string]> = [
        ["bg", p.bg],
        ["panel", p.panel],
        ["paneBg(focused)", paneBg(true, p)],
        ["paneBg(unfocused)", paneBg(false, p)],
        ["floatingPaneBg(focused)", floatingPaneBg(true, p)],
        ["floatingPaneBg(unfocused)", floatingPaneBg(false, p)],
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

      // Placeholders
      for (const [sName, sBg] of [["bg", p.bg], ["panel", p.panel], ["commandBarInput", cbInput]] as const) {
        check(`${id} placeholderText on ${sName}`, placeholderText(p, sBg), sBg);
      }
    }

    expect(failures).toEqual([]);
  });

  test("heatmap tiles expose direction without relying on colour alone", () => {
    expect(terminalHeatTileLines(10, 3, "NVDA", "+2.4%", 2.4)).toEqual(["NVDA", "+2.4%"]);
    expect(terminalHeatTileLines(11, 1, "NVDA", "+2.4%", 2.4)).toEqual(["NVDA +2.4%"]);
    expect(terminalHeatTileLines(4, 2, "NVDA", "+12.4%", 12.4)).toEqual(["NVDA", "\u25b2"]);
    expect(terminalHeatTileLines(5, 1, "OXY", "-1.8%", -1.8)).toEqual(["OXY \u25bc"]);
    expect(terminalHeatTileLines(4, 1, "OXY", "-1.8%", -1.8)).toEqual(["OXY\u25bc"]);
    expect(terminalHeatTileLines(2, 1, "NVDA", "-1.8%", -1.8)).toEqual(["\u25bc"]);
  });

  test("live ticker badges include a non-colour direction cue when narrow and stay bare when liveQuote is false", () => {
    const quote = { symbol: "M", price: 15.2, change: -0.14, changePercent: -0.9 } as any;
    expect(getTickerBadgeText({ symbol: "M", status: "ready", quote, liveQuote: false, maxTextWidth: 10 })).toBe("M");
    expect(getTickerBadgeText({ symbol: "NVDA", status: "ready", quote, liveQuote: true, maxTextWidth: 12 })).toBe("NVDA -0.9%");
    expect(getTickerBadgeText({ symbol: "NVDA", status: "ready", quote, liveQuote: true, maxTextWidth: 5 })).toBe("NVDA\u25bc");
    expect(getTickerBadgeText({ symbol: "NVDA", status: "ready", quote, liveQuote: true, maxTextWidth: 4 })).toBe("NVDA");
  });
});
