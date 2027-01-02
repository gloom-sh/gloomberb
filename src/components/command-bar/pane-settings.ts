import { t, tc } from "../../i18n";
import type { PluginRegistry } from "../../plugins/registry";
import { fuzzyFilter } from "../../utils/fuzzy-search";
import type { CloseAll } from "./layout-items/types";
import type { ResultItem } from "./list/model";
import { paneSettingValue, summarizePaneSettingValue } from "../pane-settings-dialog/value";
import { shownPaneSettings } from "../pane-settings-dialog/words";

const EXPORT_ACTIONS = [
  {
    id: "pane-export-csv", label: "Export CSV", detail: "Export the current table as an Excel-compatible CSV file.",
    words: ["download", "export", "csv", "excel"], keywords: "download data spreadsheet",
  },
  {
    id: "pane-screenshot", label: "Copy Screenshot", detail: "Copy a screenshot of the focused pane.",
    words: ["screenshot"], keywords: "copy image picture screen shot",
  },
] as const;

/** The shell checks availability again when the user chooses a row. */
export function buildPaneExportItems(
  paneId: string | null,
  registry: Pick<PluginRegistry, "paneExportAction">,
  closeAll: CloseAll,
): ResultItem[] {
  if (!paneId) return [];
  const items: ResultItem[] = [];
  for (const { id, label, detail, words, keywords } of EXPORT_ACTIONS) {
    const action = registry.paneExportAction(paneId, id);
    if (!action) continue;
    items.push({
      id, label, detail, category: "Focused Pane", kind: "action", right: action.shortcut,
      commandWords: words,
      searchText: `${t(label)} ${keywords}`,
      action: () => {
        closeAll({ revertThemePreview: false });
        return registry.paneExportAction(paneId, id)?.run();
      },
    });
  }
  return items;
}

/** The focused pane's settings as root search results. */
export function buildPaneSettingResultItems(options: {
  paneId: string | null;
  query: string;
  pluginRegistry: PluginRegistry;
  openPaneSettings: (paneId: string, fieldKey: string) => void;
}): ResultItem[] {
  if (!options.paneId) return [];
  const descriptor = options.pluginRegistry.resolvePaneSettings(options.paneId);
  if (!descriptor) return [];

  const category = descriptor.settingsDef.title || "Pane Settings";
  const paneLabel = descriptor.pane.title || descriptor.paneDef.name || descriptor.pane.paneId;
  // The direct action replaces the field that only opens the settings dialog.
  const fields = descriptor.settingsDef.fields.filter((field) => field.key !== "tableExport.csv");
  const shownFields = shownPaneSettings(descriptor.paneDef.id, fields);
  const items = fields.map((field, index): ResultItem => {
    const shown = shownFields[index]!;
    const currentValue = paneSettingValue(field, descriptor.context.settings);
    const actionSearchText = field.type === "action"
      ? `${field.actionId} ${field.actionLabel ?? ""}`
      : "";
    return {
      id: `pane-setting:${field.key}`,
      label: shown.label,
      detail: summarizePaneSettingValue(shown, currentValue),
      category,
      kind: "action",
      right: tc("setting-type", field.type),
      searchText: [
        category, t(category), paneLabel, field.label, t(shown.label),
        field.description, shown.description && t(shown.description), field.type, actionSearchText,
      ].filter(Boolean).join(" "),
      disabled: field.type === "action" && field.disabled,
      action: () => options.openPaneSettings(descriptor.paneId, field.key),
    };
  });

  return options.query
    ? fuzzyFilter(items, options.query, (item) => `${item.label} ${item.detail} ${item.right || ""} ${item.searchText || ""}`)
    : items;
}
