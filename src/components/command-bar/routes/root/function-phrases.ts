import { getLanguage, t, type AppLanguage } from "../../../../i18n";
import { collectionDisplayName } from "../../../../i18n/workspace-names";
import type { PluginRegistry } from "../../../../plugins/registry";
import type { AppConfig } from "../../../../types/config";
import type { ResultItem } from "../../list/model";
import type { CommandBarRoute } from "../../workflow/types";

type FunctionPhrases = {
  phrases: readonly string[];
  /** The built-in plugin that has to own the function: another plugin's never answers for it. */
  pluginId: string;
} & ({ templateId: string } | { commandId: string });

const WATCHLIST_TEMPLATE_ID = "new-watchlist-pane";

/**
 * Whole phrases that name a built-in function, by interface language. They are not the function's `keywords`:
 * those match loosely and promise no place in the list. Another language adds its rows here.
 */
const FUNCTION_PHRASES: Partial<Record<AppLanguage, readonly FunctionPhrases[]>> = {
  "zh-CN": [
    { phrases: ["价格提醒", "股价提醒"], pluginId: "alerts", templateId: "alerts-pane" },
    { phrases: ["创建提醒", "添加提醒", "设置提醒"], pluginId: "alerts", commandId: "set-alert" },
    { phrases: ["自选股"], pluginId: "portfolio", templateId: WATCHLIST_TEMPLATE_ID },
    { phrases: ["历史行情"], pluginId: "ticker-core", templateId: "historical-prices-pane" },
    { phrases: ["多股比较", "证券比较"], pluginId: "ticker-core", templateId: "comparison-chart-pane" },
  ],
};

export interface FunctionPhraseOptions {
  query: string;
  /** The rows on offer now: a phrase only ever leads with one of them, so a function that is off stays off. */
  rows: readonly ResultItem[];
  pluginRegistry: Pick<PluginRegistry, "getCommandPluginId" | "getPaneTemplatePluginId">;
  config: AppConfig;
  pushRoute: (route: CommandBarRoute) => void;
}

/** The row of the built-in function that the whole query names in the interface language. */
export function functionPhraseRow(options: FunctionPhraseOptions): ResultItem | undefined {
  const { config, pluginRegistry, query, rows } = options;
  const phrase = query.trim();
  const named = FUNCTION_PHRASES[getLanguage()]?.find((entry) => entry.phrases.includes(phrase));
  if (!named) return undefined;
  if ("commandId" in named) {
    return pluginRegistry.getCommandPluginId(named.commandId) === named.pluginId
      ? rows.find((row) => row.id === named.commandId && row.kind === "command")
      : undefined;
  }
  if (pluginRegistry.getPaneTemplatePluginId(named.templateId) !== named.pluginId) return undefined;
  if (named.templateId === WATCHLIST_TEMPLATE_ID && !config.watchlists.length) {
    // No list to open: the phrase makes the first one.
    return config.disabledPlugins.includes(named.pluginId) ? undefined : rows.find((row) => row.id === "new-watchlist");
  }
  const row = rows.find((candidate) => candidate.id === `pane-template:${named.templateId}:`);
  return row && named.templateId === WATCHLIST_TEMPLATE_ID ? watchlistChoiceRow(row, options) : row;
}

/** With several watchlists the row asks which one, by the names the reader gave them. */
function watchlistChoiceRow(row: ResultItem, { config, pushRoute }: FunctionPhraseOptions): ResultItem {
  if (config.watchlists.length < 2) return row;
  return {
    ...row,
    action: () => pushRoute({
      kind: "picker",
      pickerId: "open-watchlist",
      title: t("Choose a watchlist"),
      query: "",
      selectedIdx: 0,
      hoveredIdx: null,
      options: config.watchlists.map((list) => ({ id: list.id, label: collectionDisplayName(list, config) })),
    }),
  };
}
