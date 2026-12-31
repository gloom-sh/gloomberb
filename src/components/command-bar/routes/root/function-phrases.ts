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

const PRICE_TEMPLATES = new Map([
  ["日线", "graph-price-pane"],
  ["K线", "graph-price-pane"],
  ["K线图", "graph-price-pane"],
  ["价格图", "graph-price-pane"],
  ["盘中价格图", "graph-intraday-price-pane"],
  ["历史价格", "historical-prices-pane"],
  ["走势图", "graph-price-pane"],
  ["股价图", "graph-price-pane"],
  ["分时图", "graph-intraday-price-pane"],
  ["历史数据", "historical-prices-pane"],
]);

const WATCHLIST_TEMPLATE_ID = "new-watchlist-pane";

/**
 * Whole phrases that name a built-in function, by interface language. They are not the function's `keywords`:
 * those match loosely and promise no place in the list. Another language adds its rows here.
 */
const FUNCTION_PHRASES: Partial<Record<AppLanguage, readonly FunctionPhrases[]>> = {
  "zh-CN": [
    { phrases: ["价格提醒", "股价提醒", "查看提醒", "涨跌提醒", "预警"], pluginId: "alerts", templateId: "alerts-pane" },
    { phrases: ["创建提醒", "添加提醒", "设置提醒", "到价提醒"], pluginId: "alerts", commandId: "set-alert" },
    { phrases: ["自选股"], pluginId: "portfolio", templateId: WATCHLIST_TEMPLATE_ID },
    { phrases: ["历史行情"], pluginId: "ticker-core", templateId: "historical-prices-pane" },
    { phrases: ["多股比较", "证券比较"], pluginId: "ticker-core", templateId: "comparison-chart-pane" },
  ],
};

export interface FunctionPhraseOptions {
  query: string;
  activeTickerSymbol?: string | null;
  /** The rows on offer now: a phrase only ever leads with one of them, so a function that is off stays off. */
  rows: readonly ResultItem[];
  pluginRegistry: Pick<PluginRegistry, "getCommandPluginId" | "getPaneTemplatePluginId">;
  config: AppConfig;
  pushRoute: (route: CommandBarRoute) => void;
}

/** Exact price requests outrank hits in descriptions, even when a disabled template leaves no price row. */
export function pricePhraseRows(options: FunctionPhraseOptions): ResultItem[] | null {
  const { query, rows, pluginRegistry, config } = options;
  if (getLanguage() !== "zh-CN") return null;
  const text = query.trim();
  const phrase = text.replace(/^[kK]\s*(?=线)/, "K");
  const template = PRICE_TEMPLATES.get(phrase);
  if (!template) return null;

  const matches = rows.filter((item) => item.label === text && !item.disabled && item.defaultSelectable !== false);
  const lists = config.watchlists.filter((list) => list.name === text);
  if (lists.length && pluginRegistry.getPaneTemplatePluginId(WATCHLIST_TEMPLATE_ID) === "portfolio") {
    const watch = rows.find((item) => item.id === `pane-template:${WATCHLIST_TEMPLATE_ID}:` && !item.disabled);
    if (watch) {
      matches.push({ ...watchlistChoiceRow(watch, options, lists), label: text, translate: false, name: t("Watchlist") });
    }
  }

  if (config.disabledPlugins?.includes("ticker-core") || pluginRegistry.getPaneTemplatePluginId(template) !== "ticker-core") return matches;
  const row = rows.find((item) => item.id === `pane-template:${template}:` && !item.disabled);
  if (row) {
    const hint = phrase === "日线" || phrase.startsWith("K线");
    matches.push(hint ? { ...row, name: t("Uses the chart’s interval and style") } : row);
  }
  return matches;
}

/** The row of the built-in function that the whole query names in the interface language. */
export function functionPhraseRow(options: FunctionPhraseOptions): ResultItem | undefined {
  const { config, pluginRegistry, query, rows } = options;
  const phrase = query.trim();
  const named = FUNCTION_PHRASES[getLanguage()]?.find((entry) => entry.phrases.includes(phrase));
  if (!named) return undefined;
  if ("commandId" in named) {
    if (pluginRegistry.getCommandPluginId(named.commandId) !== named.pluginId) return undefined;
    const row = rows.find((item) => item.id === named.commandId && item.kind === "command");
    if (row && named.commandId === "set-alert" && options.activeTickerSymbol) {
      return { ...row, name: options.activeTickerSymbol };
    }
    return row;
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
function watchlistChoiceRow(
  row: ResultItem,
  { config, pushRoute }: FunctionPhraseOptions,
  lists = config.watchlists,
): ResultItem {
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
      options: lists.map((list) => ({ id: list.id, label: collectionDisplayName(list, config) })),
    }),
  };
}
