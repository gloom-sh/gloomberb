import { afterEach, expect, test } from "bun:test";
import { financialTemplate, financialText } from "../plugins/builtin/equities/ticker-detail/financials/display";
import { setLanguage, t, tc, tf } from ".";

/** What the exchange statement, dividend, disclosure and SEC panes look up: the call, its English, its zh-CN. */
const LOOKUPS: ReadonlyArray<[read: () => string, english: string, chinese: string]> = [
  [() => financialText("Metric"), "Metric", "项目"],
  [() => financialText("No exchange figures"), "No exchange figures", "暂无交易所财务数据"],
  [() => financialTemplate("{months} months ended {date}", { months: 6, date: "D" }), "6 months ended D", "截至D的6个月"],
  [() => financialTemplate("As of {date}", { date: "D" }), "As of D", "截至D"],
  [() => financialTemplate("{publisher} export {date}", { publisher: "TWSE", date: "D" }), "TWSE export D", "TWSE 导出于 D"],
  [() => financialTemplate("{label} (per share)", { label: "EPS" }), "EPS (per share)", "EPS（每股）"],
  [() => tc("disclosure:", "Results"), "Results", "业绩"],
  [() => tc("sec:", "Open filing"), "Open filing", "打开原始申报"],
  [() => tc("sec:", "Documents"), "Documents", "申报文件"],
  [() => t("Open dividend schedule"), "Open dividend schedule", "打开分红日程"],
  [() => t("Loading dividends..."), "Loading dividends...", "正在加载分红…"],
  [() => t("No cash distributions reported."), "No cash distributions reported.", "暂无现金分红记录。"],
  [() => t("Dividend history unavailable."), "Dividend history unavailable.", "分红历史不可用。"],
  [() => tf("Payable {date}", { date: "D" }), "Payable D", "支付日 D"],
  [() => t("Readable filing content was not available for this document."),
    "Readable filing content was not available for this document.", "此申报没有可阅读的内容。"],
  [() => t("Source / form"), "Source / form", "来源 / 表单"],
  [() => t("Loading presentations..."), "Loading presentations...", "正在加载演示材料…"],
  [() => t("Only pricing supplements."), "Only pricing supplements.", "只有定价补充文件。"],
  [() => t("Turn on Pricing supplements to list them."), "Turn on Pricing supplements to list them.", "开启定价补充文件即可列出。"],
];

afterEach(() => setLanguage("en"));

test("filing and statement lookups follow a runtime language switch without drawing their context", () => {
  for (const language of ["zh-CN", "en", "zh-TW", "es", "ja", "ko", "zh-CN"] as const) {
    setLanguage(language);
    for (const [read, english, chinese] of LOOKUPS) {
      expect(read()).toBe(language === "zh-CN" ? chinese : english);
    }
  }
});

test("the SEC pane templates keep their English names, which the CLI matches on", async () => {
  setLanguage("zh-CN");
  const { secModule } = await import("../plugins/builtin/filings/sec");
  expect(secModule.paneTemplates?.map((template) => template.label)).toEqual(["SEC", "Fund Facts"]);
});
