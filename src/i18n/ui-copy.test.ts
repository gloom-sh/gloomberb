import { afterEach, expect, test } from "bun:test";
import { setLanguage, t, tcStrictInLanguage, tf, type AppLanguage } from ".";
import { chartUiText } from "../components/chart/composite/display";
import { cdsText } from "../plugins/builtin/credit/cds/display";
import { fixedIncomeText } from "../plugins/builtin/credit/fixed-income/display";
import { chartText } from "../plugins/builtin/equities/chart-composer/chart-display";
import { optionsText } from "../plugins/builtin/derivatives/options/display";

afterEach(() => setLanguage("en"));

test("formats shared wizard and multi-select copy", () => {
  setLanguage("zh-CN");
  expect(tf("Order {order} of {total}.", { order: 2, total: 3 })).toBe("顺序：第 2 项，共 3 项。");
  expect(t("Could not update selection.")).toBe("无法更新所选内容。");
  expect(tf("Press Enter to use {value}", { value: "AAPL" })).toBe("按 Enter 使用 AAPL");
  expect(t("Enter to keep the default")).toBe("按 Enter 保留默认值");
  expect(t("Enter to continue")).toBe("按 Enter 继续");
  expect(t("Chart Series")).toBe("图表序列");
  expect(t("Catalog")).toBe("目录");

  setLanguage("en");
  expect(tf("Order {order} of {total}.", { order: 2, total: 3 })).toBe("Order 2 of 3.");
  expect(t("Could not update selection.")).toBe("Could not update selection.");
  expect(tf("Press Enter to use {value}", { value: "AAPL" })).toBe("Press Enter to use AAPL");
  expect(t("Chart Series")).toBe("Chart Series");
});

test("keeps homonyms isolated by context and never prints a raw scoped key", () => {
  setLanguage("zh-CN");
  expect(tcStrictInLanguage("zh-CN", "fixed-income:", "Spread")).toBe("国债利差");
  expect(tcStrictInLanguage("zh-CN", "cds:", "SPREAD")).toBe("利差");
  expect(tcStrictInLanguage("zh-CN", "chart:", "Spread")).toBe("差值");
  expect(tcStrictInLanguage("zh-CN", "fixed-income:", "Last")).toBe("最新成交");
  expect(tcStrictInLanguage("zh-CN", "fixed-income:", "Trades")).toBe("Trades");
  expect(tcStrictInLanguage("zh-CN", "chart:", "missing")).toBe("missing");

  for (const language of ["en", "zh-TW", "es", "ja", "ko"] as AppLanguage[]) {
    expect(tcStrictInLanguage(language, "fixed-income:", "Spread")).toBe("Spread");
    expect(tcStrictInLanguage(language, "cds:", "SPREAD")).toBe("SPREAD");
    expect(tcStrictInLanguage(language, "chart:", "Spread")).toBe("Spread");
    expect(fixedIncomeText("Last", language)).toBe("Last");
    expect(cdsText("SPREAD", language)).toBe("SPREAD");
    expect(chartText("Spread", language)).toBe("Spread");
    expect(optionsText("C BID", language)).toBe("C BID");
    expect(chartUiText("Auto Scale", language)).toBe("Auto Scale");
    for (const rendered of [
      fixedIncomeText("Last", language),
      cdsText("SPREAD", language),
      chartText("Spread", language),
      optionsText("C BID", language),
      chartUiText("Auto Scale", language),
    ]) {
      expect(rendered).not.toMatch(/^(fixed-income|cds|chart|options|chart-ui):/);
    }
  }
});
