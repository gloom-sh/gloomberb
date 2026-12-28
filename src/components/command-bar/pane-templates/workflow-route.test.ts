import { expect, test } from "bun:test";
import { getLanguage, setLanguage, t } from "../../../i18n";
import { removeExternalPlugin, upsertExternalPlugin } from "../../../plugins/external-runtime";
import type { PluginRegistry } from "../../../plugins/registry";
import type { AppState } from "../../../state/app/context";
import type { PaneTemplateDef } from "../../../types/plugin";
import { applyFormValue, displayFormRoute } from "../../form-modal/model";
import { buildPaneTemplateFormRoute, buildPluginCommandFormRoute } from "../../form-modal/routes";
import { parseRootShortcutIntent, shortcutActionLabel } from "../routes/root/shortcuts";
import { getRowPresentation } from "../view-model";
import { summarizeWorkflowFieldValue } from "../workflow/fields";
import { buildLayoutNameWorkflowRoute } from "../workflow/builtin";
import { validateRequiredWorkflowFields } from "../workflow/submit";
import { buildPaneTemplateItem } from "./items";

test("template display follows its registered owner across language changes and keeps submitted values", () => {
  const previous = getLanguage();
  const plugin = { id: "test-template-owner", name: "Fixture Settings", version: "1" };
  const template: PaneTemplateDef = {
    id: "fixture",
    paneId: "sample-pane",
    label: "New Settings",
    description: "Settings",
    shortcut: { prefix: "PFT", argPlaceholder: "ticker", argOptional: true },
    wizard: [
      { key: "intro", type: "info", label: "Intro", body: ["Menu", "Settings"] },
      { key: "name", label: "Settings", type: "textarea", placeholder: "Settings", body: ["Open"] },
      { key: "mode", label: "Menu", type: "select", options: [{ label: "Settings", value: "Open" }] },
    ],
  };
  let owner = plugin.id;
  const pluginRegistry = {
    paneTemplates: new Map([[template.id, template]]),
    allPlugins: new Map([[plugin.id, plugin]]),
    getPaneTemplatePluginId: () => owner,
  } as unknown as PluginRegistry;
  const item = () => buildPaneTemplateItem({
    template, pluginRegistry, runPaneTemplateShortcut() {}, shouldOpenTemplateConfig: () => true,
    openPaneTemplateWorkflow() {}, openPaneTemplateDirect() {},
  });
  const open = () => {
    const result = buildPaneTemplateFormRoute(pluginRegistry, template.id, "Settings", {} as AppState);
    if (result.kind !== "route") throw new Error("Expected template form");
    return applyFormValue(applyFormValue(result.route, "name", "Settings"), "mode", "Open");
  };
  const installed = { plugin, path: "/test-template-owner/index.ts", directory: "/test-template-owner" };
  upsertExternalPlugin(installed);
  try {
    setLanguage("en");
    const route = open();
    const intent = parseRootShortcutIntent({
      query: "PFT", commands: [], activeTicker: null, paneTemplates: [template],
      templateOwner: () => owner,
    });
    if (intent.kind === "none") throw new Error("Expected template shortcut");
    for (const language of ["zh-CN", "es", "ja", "ko", "zh-TW", "en", "zh-CN"] as const) {
      setLanguage(language);
      const title = language === "zh-CN" ? "Settings" : t("Settings");
      expect(shortcutActionLabel(intent)).toBe(title);
      const row = item();
      expect(getRowPresentation(row, true, true).label).toBe(title);
      expect(row.detail).toStartWith(title);
      const shown = displayFormRoute(route);
      expect(shown.title).toBe(title);
      expect(shown.subtitle).toBe(title);
      expect(shown.values).toEqual({ name: "Settings", mode: "Open", ticker: "Settings" });
      if (language !== "zh-CN") continue;
      expect(shown.pendingLabel).toContain("Settings");
      expect(shown.description).toEqual(["Menu", "Settings"]);
      expect(shown.fields[0]).toMatchObject({ label: "Settings", placeholder: "Settings", description: "Open" });
      expect(shown.fields[1]).toMatchObject({ label: "Menu", options: [{ label: "Settings", value: "Open" }] });
      expect(summarizeWorkflowFieldValue(shown.fields[1]!, shown.values.mode)).toBe("Settings");
      expect(shown.fields[2]?.label).toBe(t("Ticker"));
    }
    const required = validateRequiredWorkflowFields({
      fields: [{ ...route.fields[0]!, required: true }],
      values: {},
      getFieldStringValue: () => "",
    });
    expect(displayFormRoute({ ...route, requiredFieldId: required?.fieldId }).error).toBe("Settings不能为空。");
    // Our own words: a built-in's, and those of a plugin of ours that installs like any other.
    for (const official of [false, true]) {
      owner = official ? plugin.id : "application";
      if (official) upsertExternalPlugin({ ...installed, repo: "gloom-sh/fixture" });
      expect(getRowPresentation(item(), false, false).label).toBe("设置");
      const ours = displayFormRoute({ ...open(), error: "Use SYMBOL above|below|crosses PRICE." });
      expect(ours.error).toBe("格式：SYMBOL above|below|crosses PRICE。");
      expect(ours.title).toBe("设置");
      expect(ours.fields[0]).toMatchObject({ label: "设置", placeholder: "设置" });
      expect(summarizeWorkflowFieldValue(ours.fields[1]!, "Open")).toBe("设置");
    }
  } finally {
    removeExternalPlugin(plugin.id);
    setLanguage(previous);
  }
});

test("a wizard can scope its option labels without changing the values or the definitions remote control reads", () => {
  const previous = getLanguage();
  try {
    setLanguage("zh-CN");
    const result = buildPluginCommandFormRoute({
      id: "fixture", label: "Feed", category: "config", keywords: [], execute() {},
      wizard: [
        { key: "category", label: "Category", type: "select", optionLabelContext: "news:", options: [
          { label: "General", value: "general" }, { label: "Tech", value: "tech" },
        ] },
        { key: "other", label: "Other", type: "select", options: [{ label: "General", value: "general" }] },
      ],
    }, {} as AppState, { category: "general" });
    if (result.kind !== "route") throw new Error("Missing wizard");
    const route = applyFormValue(result.route, "category", "tech");
    for (const language of ["zh-CN", "en", "zh-TW", "es", "ja", "ko", "zh-CN"] as const) {
      setLanguage(language);
      const [category, other] = displayFormRoute(route).fields;
      if (category?.type !== "select" || other?.type !== "select") throw new Error("Missing options");
      expect(category.options.map((option) => option.label))
        .toEqual(language === "zh-CN" ? ["综合", "科技"] : [t("General"), t("Tech")]);
      expect(other.options[0]!.label).toBe(t("General"));
      expect(category.options.map((option) => option.value)).toEqual(["general", "tech"]);
      expect(route.values.category).toBe("tech");
      expect(route.fields[0]).toMatchObject({ options: [
        { label: "General", value: "general" }, { label: "Tech", value: "tech" },
      ] });
    }
  } finally {
    setLanguage(previous);
  }
});

test("a layout's required error follows the open form and clears on edit", () => {
  const previous = getLanguage();
  try {
    const route = buildLayoutNameWorkflowRoute("new-layout", [], 0);
    const missing = validateRequiredWorkflowFields({
      fields: route.fields, values: route.values, getFieldStringValue: () => "  ",
    });
    expect(missing?.fieldId).toBe("name");
    const invalid = { ...route, requiredFieldId: missing?.fieldId };
    for (const language of ["en", "zh-CN", "en"] as const) {
      setLanguage(language);
      expect(displayFormRoute(invalid).error).toBe(language === "en" ? "Layout Name is required." : "布局名称不能为空。");
      const edited = displayFormRoute(applyFormValue(invalid, "name", "Settings"));
      expect(edited.values.name).toBe("Settings");
      expect(edited.error).toBeNull();
    }
  } finally {
    setLanguage(previous);
  }
});
