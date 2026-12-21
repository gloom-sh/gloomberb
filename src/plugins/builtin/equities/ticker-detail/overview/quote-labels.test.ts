import { afterEach, describe, expect, test } from "bun:test";
import { getLanguage, setLanguage, t } from "../../../../../i18n";
import { displayWidth } from "../../../../../utils/format";
import { figureLabel, figureShortLabel, overviewText, presentedFigure } from "./figure-labels";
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
});

describe("overview figure labels", () => {
  const shares = { label: "Shares Out", value: "15.1B" };
  const shown = (field: { label: string; value: string }, width: number, kind: "equity" | "fund") =>
    figureLabel(presentedFigure(field, width, kind).label, kind);

  test("Simplified Chinese reads a fund's units apart from a company's shares and float", () => {
    setLanguage("zh-CN");
    expect(shown(shares, 40, "equity")).toBe("总股本");
    expect(shown({ label: "Float", value: "14.8B" }, 40, "equity")).toBe("流通股");
    expect(shown(shares, 40, "fund")).toBe("基金总份额");
    expect(shown({ label: "Float", value: "1.2B" }, 40, "fund")).toBe("流通份额");
    expect(shown({ label: "Inst Own", value: "62.1%" }, 40, "fund")).toBe("机构持股");
    expect(figureLabel("Fwd P/E FY27", "equity")).toBe("预期市盈率 FY27");
    expect(figureLabel("Fwd P/E", "equity")).toBe("预期市盈率");
    // A grid cell holds the twelve cells English's Fwd P/E FY27 takes; the year survives in them.
    expect(figureShortLabel("Fwd P/E FY27")).toBe("预期PE FY27");
    expect(displayWidth(figureShortLabel("Fwd P/E FY27")!)).toBeLessThanOrEqual(displayWidth("Fwd P/E FY27"));
    expect(figureShortLabel("Fwd P/E")).toBeUndefined();
    expect(presentedFigure({ label: "Fwd P/E FY27", value: "28.5" }, 40, "equity")).toMatchObject({ label: "Fwd P/E FY27", value: "28.5×" });
    // Other panes keep their own words for the same English.
    expect(overviewText("Valuation")).toBe("估值");
    for (const word of ["Valuation", "Revenue", "Float", "Insiders", "Evidence", "matches"]) expect(t(word)).toBe(word);
  });

  test("a column too narrow for a label's words takes its short label, measured in the app's language", () => {
    setLanguage("en");
    expect(shown(shares, 25, "equity")).toBe("Shares outstanding");
    expect(shown(shares, 24, "equity")).toBe("Shares out");
    expect(shown({ label: "Inst Own", value: "62.1%" }, 18, "equity")).toBe("Inst Own");
    setLanguage("zh-CN");
    expect(shown(shares, 17, "fund")).toBe("基金总份额");
    expect(shown(shares, 16, "fund")).toBe("总份额");
    expect(shown({ label: "Short Float", value: "0.8%" }, 22, "equity")).toBe("空头占流通股比例");
    expect(shown({ label: "Short Float", value: "0.8%" }, 21, "equity")).toBe("空头占比");
    expect(shown({ label: "FCF", value: "$98.5B" }, 17, "equity")).toBe("FCF");
  });

  test("every other language reads the figures as its plain dictionary does", () => {
    const labels = ["Shares Out", "Shares outstanding", "Shares out", "Float", "Inst Own", "Institutions", "Short Float",
      "Short % of float", "Net Income", "Net income", "FCF", "Free cash flow", "Revenue", "Fwd P/E", "Fwd P/E FY27", "P/E (TTM)"];
    for (const language of ["en", "zh-TW", "es", "ja", "ko"] as const) {
      setLanguage(language);
      for (const label of labels) {
        for (const kind of ["equity", "fund"] as const) expect(figureLabel(label, kind), `${language} ${label}`).toBe(t(label));
      }
      for (const title of ["Valuation", "Financials", "Ownership", "Evidence"]) expect(overviewText(title)).toBe(t(title));
      expect(figureShortLabel("Fwd P/E FY27"), language).toBeUndefined();
    }
  });
});
