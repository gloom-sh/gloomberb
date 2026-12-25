import { describe, expect, test } from "bun:test";
import { formatTemplate, getLanguage, setLanguage, t, tc, tcStrict } from ".";
import { zhCN } from "./zh-cn";
import {
  scopedExistingTemplate,
  scopedExistingText,
  scopedHint,
  scopedTemplate,
  scopedText,
  zhOnlyTemplate,
  zhOnlyText,
} from "./scoped-display";

const LANGS = ["en", "zh-CN", "zh-TW", "es", "ja", "ko"] as const;
const PREFIXES = [
  "alerts:",
  "notifications:",
  "connections:",
  "plugins:",
  "onboarding:",
  "price-selector:",
  "account:",
  "ambiguous:",
];

describe("scoped display helpers", () => {
  test("strict context keys translate in zh-CN and never leak a prefix in any language", () => {
    const previous = getLanguage();
    try {
      for (const language of LANGS) {
        setLanguage(language);
        for (const [key, translation] of Object.entries(zhCN)) {
          const prefix = PREFIXES.find((candidate) => key.startsWith(candidate));
          if (!prefix) continue;
          const source = key.slice(prefix.length);
          expect(tc(prefix, source)).not.toStartWith(prefix);
          expect(tcStrict(prefix, source)).not.toStartWith(prefix);
          if (language === "zh-CN") {
            expect(tcStrict(prefix, source)).toBe(translation);
          } else {
            expect(tcStrict(prefix, source)).toBe(source);
          }
        }
      }
    } finally {
      setLanguage(previous);
    }
  });

  test("homonyms use their context rather than the global dictionary", () => {
    const previous = getLanguage();
    try {
      setLanguage("zh-CN");
      expect(t("Move")).toBe("移动");
      expect(tc("alerts:", "Move")).toBe("变动");
      expect(tc("notifications:", "Message")).toBe("消息");
      expect(tc("connections:", "Open")).toBe("已打开");
      expect(tcStrict("alerts:", "Move")).toBe("变动");
    } finally {
      setLanguage(previous);
    }
  });

  test("plain scoped helpers leave en, zh-TW, es, ja and ko untouched", () => {
    expect(scopedText("alerts:", "Move", "en")).toBe("Move");
    expect(scopedText("alerts:", "Move", "zh-TW")).toBe("Move");
    expect(scopedText("alerts:", "Move", "es")).toBe("Move");
    expect(scopedText("alerts:", "Move", "ja")).toBe("Move");
    expect(scopedText("alerts:", "Move", "ko")).toBe("Move");
    expect(scopedText("alerts:", "Move", "zh-CN")).toBe("变动");
    expect(scopedTemplate("alerts:", "{rule} will no longer be watched.", { rule: "AAPL" }, "zh-CN"))
      .toBe("AAPL 将不再被监控。");
    expect(scopedTemplate("alerts:", "{rule} will no longer be watched.", { rule: "AAPL" }, "es"))
      .toBe("AAPL will no longer be watched.");
    expect(scopedHint("alerts:", "Re-arm", "re-arm", "zh-CN")).toBe(" 重新启用");
    expect(scopedHint("alerts:", "Re-arm", "re-arm", "es")).toBe("re-arm");
  });

  test("existing-translation helpers preserve prior non-zh translations", () => {
    const previous = getLanguage();
    try {
      expect(scopedExistingText("plugins:", "Turn off", "zh-CN")).toBe("关闭");
      setLanguage("es");
      expect(scopedExistingText("plugins:", "Turn off", "es")).toBe(t("Turn off"));
      setLanguage("zh-TW");
      expect(scopedExistingText("plugins:", "Turn off", "zh-TW")).toBe(t("Turn off"));
      setLanguage("ja");
      expect(scopedExistingTemplate("plugins:", "{count} on", { count: 2 }, "ja")).toBe(
        formatTemplate(t("{count} on"), { count: 2 }),
      );
    } finally {
      setLanguage(previous);
    }
  });

  test("zh-only helpers do not change any other language", () => {
    expect(zhOnlyText("Menu", "zh-CN")).toBe("菜单");
    expect(zhOnlyText("Menu", "en")).toBe("Menu");
    expect(zhOnlyText("Menu", "zh-TW")).toBe("Menu");
    expect(zhOnlyText("Menu", "es")).toBe("Menu");
    expect(zhOnlyText("Menu", "ja")).toBe("Menu");
    expect(zhOnlyText("Menu", "ko")).toBe("Menu");
    expect(zhOnlyTemplate("Edit {label}", { label: "AAPL" }, "zh-CN")).toBe("编辑 AAPL");
    expect(zhOnlyTemplate("Edit {label}", { label: "AAPL" }, "en")).toBe("Edit AAPL");
    expect(zhOnlyTemplate("Edit {label}", { label: "AAPL" }, "es")).toBe("Edit AAPL");
  });
});
