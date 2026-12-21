import { afterEach, describe, expect, test } from "bun:test";
import { getLanguage, setLanguage, t, tf } from "../../../../../i18n";
import { quoteText } from "./quote-labels";

const initialLanguage = getLanguage();
const languages = ["zh-CN", "zh-TW", "es", "ja", "ko"] as const;
const quoteLabels = [
  "Close",
  "Last",
  "Open",
  "Prev close",
  "Reference",
  "Spread",
  "Midpoint",
  "Change",
  "Bid/ask",
  "Bid",
  "Ask",
  "Price breakdown",
  "price breakdown",
  "Breakdown",
  "Show price breakdown",
  "Hide price breakdown",
  "What changed",
];

afterEach(() => {
  setLanguage(initialLanguage);
});

describe("quote labels", () => {
  test("Chinese closing price does not read as the Close action", () => {
    setLanguage("zh-CN");
    expect(quoteText("Close")).toBe("收盘价");
    expect(t("Close")).toBe("关闭");
    expect(quoteText("Last")).toBe("最新价");
    expect(quoteText("Open")).toBe("开盘价");
    expect(t("Open")).toBe("打开");
    expect(quoteText("Prev close")).toBe("前收盘价");
    expect(quoteText("Bid/ask")).toBe("买卖盘");
    expect(quoteText("Price breakdown")).toBe("价格明细");
    expect(quoteText("What changed")).toBe("近期变化");
  });

  test("every shipped language has quote wording for all price fields", () => {
    for (const language of languages) {
      setLanguage(language);
      expect(quoteText("Close")).not.toBe(t("Close"));
      expect(quoteText("Open")).not.toBe(t("Open"));
      for (const label of quoteLabels) {
        expect(quoteText(label), `${language} ${label}`).not.toBe(label);
      }
    }
  });

  test("English keeps the source labels", () => {
    setLanguage("en");
    for (const label of quoteLabels) {
      expect(quoteText(label)).toBe(label);
    }
  });

  test("PR-2 Simplified Chinese vocabulary keeps overview and member terms visible", () => {
    setLanguage("zh-CN");
    expect(["Valuation", "Revenue", "Net income", "Free cash flow", "Operating margin", "Net margin"].map(t)).toEqual([
      "估值", "营业总收入", "净利润", "自由现金流", "营业利润率", "净利率",
    ]);
    expect(t("equity:Shares outstanding")).toBe("总股本");
    expect(t("fund:Shares outstanding")).toBe("流通份额");
    expect(tf("Fwd P/E {year}", { year: "FY27" })).toBe("预期市盈率 FY27");
    expect(t("Float")).toBe("流通股");
    expect(t("fund:Float")).toBe("流通份额");
    expect(t("P&L")).toBe("盈亏");
    expect(t("Broker P&L")).toBe("券商盈亏");
    expect(t("Mixed P&L")).toBe("混合盈亏");
    expect(t("members")).toBe("成员");
    expect(t("matches")).toBe("匹配项");
  });
});
