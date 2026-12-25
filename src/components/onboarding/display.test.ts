import { describe, expect, test } from "bun:test";
import { getLanguage, setLanguage, t } from "../../i18n";
import { collectionDisplayName } from "../../i18n/workspace-names";
import { createManualWatchlist } from "../../portfolio/mutations";
import type { AppConfig } from "../../types/config";
import { firstRunWatchlist } from "./first-run-workspace";
import {
  onboardingErrorText,
  onboardingExistingText,
  onboardingPluginCount,
  onboardingTemplate,
  onboardingText,
} from "./display";

describe("onboarding Simplified Chinese display", () => {
  test("plugin counts and install notices keep plugin names and counts exact", () => {
    expect(onboardingPluginCount(1, "World Map", "zh-CN")).toBe("World Map");
    expect(onboardingPluginCount(2, "World Map", "zh-CN")).toBe("2 个插件");
    expect(onboardingPluginCount(2, "World Map", "en")).toBe("2 plugins");
    expect(onboardingTemplate("Installing {plugins} in the background...", { plugins: "2 个插件" }, "zh-CN"))
      .toBe("正在后台安装 2 个插件…");
    expect(onboardingTemplate("Installed {installed}; {count} failed ({names}). Install anytime from Plugins.", {
      installed: "World Map",
      count: 1,
      names: "Bio & FDA",
    }, "zh-CN")).toBe("已安装 World Map；1 个失败（Bio & FDA）。可随时在插件页重新安装。");
    expect(onboardingTemplate("Installing {plugins} in the background...", { plugins: "2 plugins" }, "en"))
      .toBe("Installing 2 plugins in the background...");
  });

  test("client errors localize in zh-CN and raw provider errors pass through", () => {
    expect(onboardingErrorText("Unable to connect the broker.", "zh-CN")).toBe("无法连接券商。");
    expect(onboardingErrorText("Broker setup is incomplete.", "zh-CN")).toBe("券商设置不完整。");
    expect(onboardingErrorText('Unknown broker "ibkr".', "zh-CN")).toBe("未知券商“ibkr”。");
    expect(onboardingErrorText('No position "AAPL" is listed.', "zh-CN")).toBe("未列出代码为 AAPL 的持仓。");
    expect(onboardingErrorText("No position at that index is listed.", "zh-CN")).toBe("未列出该索引处的持仓。");
    expect(onboardingErrorText("No price yet. Enter the average cost.", "zh-CN")).toBe("暂无价格，请输入平均成本。");
    expect(onboardingErrorText("Shares cannot be 0. Enter a negative number for a short.", "zh-CN"))
      .toBe("数量不能为 0。做空请输入负数。");
    expect(onboardingErrorText("Average cost 1,234 could be 1234 (thousands) or 1.234 (decimal comma); type 1234 or 1.234.", "zh-CN"))
      .toBe("平均成本 1,234 既可读作 1234（千分位）或 1.234（逗号小数）；请输入 1234 或 1.234。");
    expect(onboardingErrorText("broker API rejected the request", "zh-CN")).toBe("broker API rejected the request");
    expect(onboardingErrorText("broker API rejected the request", "es")).toBe("broker API rejected the request");
  });

  test("existing t() onboarding copy keeps other languages and omits raw marker text", () => {
    const previous = getLanguage();
    try {
      expect(onboardingText("As of {time}", "zh-CN")).toBe("截至 {time}");
      expect(onboardingText("As of {time}", "en")).toBe("As of {time}");
      expect(onboardingTemplate("As of {time}", { time: "09:30" }, "zh-CN")).toBe("截至 09:30");
      expect(onboardingText("Price time unavailable", "zh-CN")).toBe("价格时间不可用");
      expect(onboardingExistingText("Positions", "zh-CN")).toBe("持仓");
      setLanguage("es");
      expect(onboardingExistingText("Positions", "es")).toBe(t("Positions"));
      expect(onboardingErrorText("Shares must be a number.", "es")).toBe(t("Shares must be a number."));
      setLanguage("en");
      expect(onboardingErrorText("Shares must be a number.", "en")).toBe("Shares must be a number.");
    } finally {
      setLanguage(previous);
    }
  });

  test("generated Starters names display in zh-CN without changing persisted values", () => {
    const previous = getLanguage();
    try {
      const base = {
        portfolios: [],
        watchlists: [{ id: "user", name: "Watchlist", nameIsDefault: false }],
      } as unknown as AppConfig;
      const generated = firstRunWatchlist(base, new Map());
      const starters = generated.config.watchlists.find((watchlist) => watchlist.name === "Starters");
      expect(starters).toBeDefined();
      expect(starters?.name).toBe("Starters");
      setLanguage("zh-CN");
      expect(collectionDisplayName(starters!, generated.config)).toBe("初始列表");
      setLanguage("en");
      expect(collectionDisplayName(starters!, generated.config)).toBe("Starters");
      const renamed = { ...starters!, nameIsDefault: false };
      setLanguage("zh-CN");
      expect(collectionDisplayName(renamed, generated.config)).toBe("Starters");
      const manual = createManualWatchlist("Starters");
      expect(manual).toMatchObject({ name: "Starters", nameIsDefault: false });
    } finally {
      setLanguage(previous);
    }
  });
});
