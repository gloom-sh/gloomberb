import { describe, expect, test } from "bun:test";
import { getLanguage, setLanguage } from "../../i18n";
import { toastActionLabel } from "../../i18n/toast-display";
import { localizedUiError } from "../../utils/ui-error-text";
import { choiceMatches } from "./choice-dialog";
import {
  multiSelectOptionDescription,
  multiSelectOptionLabel,
  summarizeMultiSelectValues,
} from "./multi-select";

describe("shared display contracts", () => {
  test("multi-select options only localize when explicitly opted in", () => {
    expect(multiSelectOptionLabel({ label: "All" }, "zh-CN")).toBe("All");
    expect(multiSelectOptionLabel({ label: "All", translate: true }, "zh-CN")).toBe("全部");
    expect(multiSelectOptionLabel({ label: "All", translate: false }, "zh-CN")).toBe("All");
    expect(multiSelectOptionLabel({ label: "All", displayLabel: "显式标签", translate: true }, "zh-CN")).toBe("显式标签");
    expect(multiSelectOptionLabel({ label: "All", translate: true }, "es")).toBe("All");
    expect(multiSelectOptionDescription({ description: "Everything", translate: true }, "zh-CN")).toBe("全部");
    expect(multiSelectOptionDescription({ description: "Everything", translate: true }, "ja")).toBe("Everything");
  });

  test("multi-select summaries do not translate caller-empty labels or user values", () => {
    const options = [
      { value: "all", label: "All", translate: true },
      { value: "aapl", label: "AAPL" },
    ];
    expect(summarizeMultiSelectValues({ options, selectedValues: [], emptyLabel: "All", language: "zh-CN" })).toBe("All");
    expect(summarizeMultiSelectValues({ options, selectedValues: ["aapl"], language: "zh-CN" })).toBe("AAPL");
    expect(summarizeMultiSelectValues({ options, selectedValues: ["all"], language: "zh-CN" })).toBe("全部");
    expect(summarizeMultiSelectValues({ options, selectedValues: ["all", "aapl"], language: "zh-CN" })).toBe("全部, AAPL");
    expect(summarizeMultiSelectValues({ options, selectedValues: ["all", "aapl", "nvda"], language: "zh-CN" })).toBe("已选 3 项");
    expect(summarizeMultiSelectValues({ options, selectedValues: ["all", "aapl", "nvda"], language: "en" })).toBe("3 selected");
  });

  test("choice filtering can index zh-CN fixed copy but not user-provided labels", () => {
    const fixed = { id: "all", label: "All" };
    const user = { id: "custom", label: "All", translate: false };
    expect(choiceMatches(fixed, "全部", "zh-CN")).toBe(true);
    expect(choiceMatches(user, "全部", "zh-CN")).toBe(false);
    expect(choiceMatches(user, "all", "zh-CN")).toBe(true);
    expect(choiceMatches(fixed, "全部", "es")).toBe(false);
    expect(choiceMatches(fixed, "all", "es")).toBe(true);
  });

  test("toast actions localize only the fixed action allowlist", () => {
    expect(toastActionLabel("Open", "zh-CN")).toBe("打开");
    expect(toastActionLabel("Undo", "zh-CN")).toBe("撤销");
    expect(toastActionLabel("Sign in", "zh-CN")).toBe("登录");
    expect(toastActionLabel("Copy link", "zh-CN")).toBe("复制链接");
    expect(toastActionLabel("Resend link", "zh-CN")).toBe("重新发送链接");
    expect(toastActionLabel("Review", "zh-CN")).toBe("检查");
    expect(toastActionLabel("Open Plugins", "zh-CN")).toBe("打开插件");
    expect(toastActionLabel("Turn on", "zh-CN")).toBe("开启");
    expect(toastActionLabel("Plugin Action", "zh-CN")).toBe("Plugin Action");
    expect(toastActionLabel("Open", "en")).toBe("Open");
    expect(toastActionLabel("Open", "es")).toBe("Open");
    expect(toastActionLabel("Open", "zh-TW")).toBe("Open");
  });

  test("shared UI error formatting keeps non-zh output and parses client-owned formats", () => {
    const previous = getLanguage();
    try {
      setLanguage("zh-CN");
      expect(localizedUiError('No quote found for "AAPL".')).toBe("未找到 AAPL 的报价。");
      expect(localizedUiError('The quote for "AAPL" is stale.')).toBe("AAPL 的行情已过期。");
      expect(localizedUiError("Waiting for the 2026-11-20 daily close of SPY."))
        .toBe("正在等待 SPY 于 2026-11-20 的日收盘。");
      expect(localizedUiError("Average cost 1,234 could be 1234 (thousands) or 1.234 (decimal comma); type 1234 or 1.234."))
        .toBe("平均成本 1,234 既可读作 1234（千分位）或 1.234（逗号小数）；请输入 1234 或 1.234。");
      expect(localizedUiError("Shares 1.250 could be 1250 (thousands) or 1.25 (decimal point), and NVDA:NASDAQ trades in whole shares; type 1250 or 1.2500."))
        .toBe("股数 1.250 既可读作 1250（千分位）或 1.25（点号小数），且 NVDA:NASDAQ 按整股交易；请输入 1250 或 1.2500。");
      expect(localizedUiError("Contracts 1,250 could be 1250 (thousands) or 1.250 (decimal comma); type 1250 or 1.250."))
        .toBe("合约数 1,250 既可读作 1250（千分位）或 1.250（逗号小数）；请输入 1250 或 1.250。");
      expect(localizedUiError(
        "OTC FX implied volatility is not served for JPY=X. FXY options are listed ETF options, not spot FX. Thin quotes may leave no usable 30-day IV reading. Inspect with gloom fn OVDV FXY or gloom options FXY.",
      )).toBe(
        "不提供 JPY=X 的场外外汇隐含波动率。FXY 期权是上市 ETF 期权，并非现货外汇。报价稀疏时可能无法得到可用的 30 天 IV 读数。请使用 gloom fn OVDV FXY 或 gloom options FXY 检查。",
      );
      expect(localizedUiError("Futures options implied volatility is not served for GC=F. IV level rules use supported listed options, not futures options."))
        .toBe("不提供 GC=F 的期货期权隐含波动率。IV 水平提醒仅支持受支持的上市期权，不支持期货期权。");
      expect(localizedUiError('Unknown broker "IBKR".')).toBe("未知券商“IBKR”。");
      expect(localizedUiError('Watchlist "Tech" already exists.')).toBe("自选列表“Tech”已存在。");
      expect(localizedUiError('Unknown pane template "chart".')).toBe("未知面板模板“chart”。");
      expect(localizedUiError('Unknown pane "chart".')).toBe("未知面板“chart”。");
      expect(localizedUiError("Can't create chart right now.")).toBe("当前无法创建 chart。");
      expect(localizedUiError('No ticker match found for "APPLE". Did you mean AAPL?')).toBe("未找到“APPLE”的代码匹配。 Did you mean AAPL?");
      expect(localizedUiError("Choose a manual portfolio.")).toBe("请选择手动投资组合。");
      expect(localizedUiError("provider said: rate limited")).toBe("provider said: rate limited");
      setLanguage("es");
      expect(localizedUiError('No quote found for "AAPL".')).toBe('No quote found for "AAPL".');
      expect(localizedUiError('Unknown broker "IBKR".')).toBe('Unknown broker "IBKR".');
    } finally {
      setLanguage(previous);
    }
  });
});
