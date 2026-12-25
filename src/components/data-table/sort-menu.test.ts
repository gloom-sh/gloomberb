import { afterEach, expect, test } from "bun:test";
import { setLanguage, t, type AppLanguage } from "../../i18n";
import { perpsSortLabel } from "../../plugins/builtin/crypto/perps/model";
import { choiceMatches } from "../ui/choice-dialog";
import type { DataTableColumn } from "../ui";
import { columnName } from "./column-menu";
import { sortableColumnLabel } from "./sort-menu";

afterEach(() => setLanguage("en"));

const columns: DataTableColumn[] = [
  { id: "spread", label: "SPREAD", displayLabel: "利差", width: 8, align: "right" },
  { id: "open", label: "Open", width: 6, align: "left" },
  { id: "titled", label: "", title: "Session", width: 8, align: "left" },
  { id: "spacer", label: "", width: 1, align: "left" },
];

test("uses context displayLabel names while excluding id-only spacer columns", () => {
  setLanguage("zh-CN");
  expect(columnName(columns[0]!)).toBe("利差");
  expect(sortableColumnLabel(columns[0]!)).toBe("利差");
  expect(sortableColumnLabel(columns[1]!)).toBe("Open");
  expect(sortableColumnLabel(columns[2]!)).toBe("Session");
  expect(sortableColumnLabel(columns[3]!)).toBe("");

  // Display helpers never rewrite the raw column used by sorting and CSV export.
  expect(columns[0]!.id).toBe("spread");
  expect(columns[0]!.label).toBe("SPREAD");
  expect(columns[2]!.label).toBe("");
});

test("choice matching follows the visible localized label and keeps raw search aliases", () => {
  setLanguage("zh-CN");
  const localized = { id: "spread", label: "利差", translate: false, keywords: ["SPREAD"] };
  expect(choiceMatches(localized, "利差")).toBe(true);
  expect(choiceMatches(localized, "spread")).toBe(true);
  expect(choiceMatches(localized, "利")).toBe(true);
  expect(choiceMatches(localized, "missing")).toBe(false);

  const translated = { id: "chart", label: "Chart", translate: true };
  expect(choiceMatches(translated, "chart")).toBe(true);
  expect(choiceMatches(translated, "图表")).toBe(true);
  expect(choiceMatches({ id: "grouped", label: "Item", group: "Markets", description: "Detail", detail: "Right" }, "right"))
    .toBe(true);

  setLanguage("en");
  expect(choiceMatches(translated, "chart")).toBe(true);
  expect(choiceMatches(translated, "图表")).toBe(false);

  setLanguage("es");
  expect(choiceMatches({ id: "continue", label: "Continue", translate: true }, "continue")).toBe(true);
  expect(choiceMatches({ id: "continue", label: "Continue", translate: true }, "continuar")).toBe(false);
});

test("uses distinct Sort by menu and dialog labels without leaking scoped keys", () => {
  setLanguage("zh-CN");
  expect(t("Sort by")).toBe("排序方式");
  expect(t("Sort by…")).toBe("按列排序…");
  expect(t("Reverse Sort")).toBe("反向排序");
  expect(t("Clear Sort")).toBe("清除排序");
  expect(t("No matches")).toBe("无匹配结果");
  expect(t("No choices.")).toBe("没有可选项。");
  expect(t("Sort")).toBe("排序");

  for (const language of ["en", "zh-TW", "es", "ja", "ko"] as AppLanguage[]) {
    setLanguage(language);
    expect(t("Sort by…")).not.toContain(":");
    expect(t("Reverse Sort")).not.toContain(":");
  }
});

test("localizes Perps order options without changing API sort values", () => {
  expect(perpsSortLabel("oi", "zh-CN")).toBe("OI（持仓量）");
  expect(perpsSortLabel("funding", "zh-CN")).toBe("资金费率");
  expect(perpsSortLabel("oi-change", "zh-CN")).toBe("持仓量变动");
  expect(perpsSortLabel("premium", "zh-CN")).toBe("溢价");
  expect(perpsSortLabel("long-short", "zh-CN")).toBe("多头占比");
  expect(perpsSortLabel("unknown", "zh-CN")).toBe("unknown");

  for (const language of ["en", "zh-TW", "es", "ja", "ko"] as AppLanguage[]) {
    expect(perpsSortLabel("funding", language)).toBe("Funding");
    expect(perpsSortLabel("long-short", language)).toBe("Long %");
  }
});
