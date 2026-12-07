import type { BrokerDirectoryEntry } from "../../brokers/directory";
import { tf } from "../../i18n";
import { buildAddToPortfolioWorkflow, openedListingMeta } from "../command-bar/workflow/portfolio-position";
import type { PluginRegistry } from "../../plugins/registry";
import {
  getFocusedCollectionId,
  getFocusedTickerSymbol,
  type AppState,
} from "../../state/app/context";
import { commandPromptTicker } from "../../layout/selected-ticker";
import type { CommandDef, PaneTemplateCreateOptions } from "../../types/plugin";
import type { TickerRecord } from "../../types/ticker";
import { buildPaneTemplateWorkflowRoute } from "../command-bar/pane-templates/workflow-route";
import { buildBrokerWorkflowRoute } from "../command-bar/workflow/broker";
import { buildBuiltInWorkflowRoute, buildSetPortfolioPositionRoute } from "../command-bar/workflow/builtin";
import { getFirstVisibleFieldId, getVisibleWorkflowFields, normalizeWizardFields } from "../command-bar/workflow/fields";
import type { FormRoute } from "./model";
import { getSharedMarketDataCoordinator } from "../../market-data/coordinator";
import { resolveEntryData } from "../../market-data/selectors";
import { instrumentFromTicker } from "../../market-data/request-types";
import { listedSymbol, listHomeMarket } from "../../portfolio/listed-symbol";
import { tickerDisplayName } from "../../portfolio/column-values";

/** What to fill in, once the host resolved what the caller asked for. */
export type FormRouteResult =
  | { kind: "route"; route: FormRoute }
  | { kind: "notice"; message: string }
  | { kind: "none" };

function focusedTicker(state: AppState): TickerRecord | null {
  const symbol = getFocusedTickerSymbol(state);
  return symbol ? state.tickers.get(symbol) ?? null : null;
}

/** The currency a ticker's loaded quote is in, which for corn is US cents (USX); null before it loads. */
function loadedQuoteCurrency(state: AppState, ticker: TickerRecord): string | null {
  const stored = state.financials.get(ticker.metadata.ticker)?.quote?.currency;
  if (stored) return stored;
  const instrument = instrumentFromTicker(ticker);
  const coordinator = getSharedMarketDataCoordinator();
  return (instrument && coordinator ? resolveEntryData(coordinator.getQuoteEntry(instrument))?.currency : null) || null;
}

export function buildBuiltInFormRoute(
  actionId: string,
  state: AppState,
  brokerDirectory: BrokerDirectoryEntry[],
): FormRouteResult {
  const activeTicker = focusedTicker(state);
  return buildBuiltInWorkflowRoute({
    actionId,
    activeCollectionId: getFocusedCollectionId(state),
    activeTicker,
    activeQuoteCurrency: activeTicker ? loadedQuoteCurrency(state, activeTicker) : null,
    buildBrokerWorkflow: (title, subtitle, submitLabel) => buildBrokerWorkflowRoute({
      directory: brokerDirectory,
      submitLabel,
      subtitle,
      title,
    }),
    config: state.config,
  });
}

/** A plugin command's wizard as one form. */
export function buildPluginCommandFormRoute(
  command: CommandDef,
  state: AppState,
  values?: Record<string, string>,
  focus?: string,
): FormRouteResult {
  if (!command.wizard || command.wizard.length === 0) return { kind: "none" };
  let defaults: Record<string, string> | undefined = values;
  if (!defaults) {
    try {
      defaults = command.shortcutArg?.parse?.("", { activeTicker: getFocusedTickerSymbol(state) });
    } catch {
      // Intentional ignore: a parser that rejects an empty argument leaves the form at its field defaults.
      defaults = undefined;
    }
  }
  const normalized = normalizeWizardFields(command.wizard);
  const initialValues = { ...normalized.initialValues, ...(defaults ?? {}) };
  return {
    kind: "route",
    route: {
      kind: "workflow",
      workflowId: `plugin-command:${command.id}`,
      title: command.label,
      subtitle: command.description,
      description: normalized.description,
      fields: normalized.fields,
      values: initialValues,
      activeFieldId: focus && getVisibleWorkflowFields(normalized.fields, initialValues).some((field) => field.id === focus)
        ? focus
        : getFirstVisibleFieldId(normalized.fields, initialValues),
      submitLabel: command.label,
      pendingLabel: normalized.pendingLabel,
      successLabel: normalized.successLabel,
      pending: false,
      error: null,
      successBehavior: "close",
      payload: { kind: "plugin-command", actionId: command.id },
    },
  };
}

export function buildAddToPortfolioFormRoute(
  ticker: TickerRecord,
  portfolioId: string | null | undefined,
  state: AppState,
): FormRouteResult {
  const workflow = buildAddToPortfolioWorkflow(state.config, {
    preferredPortfolioId: portfolioId,
    ticker,
    quoteCurrency: loadedQuoteCurrency(state, ticker),
    defaultAvgCost: state.financials.get(ticker.metadata.ticker)?.quote?.price ?? null,
  });
  if (!workflow) return { kind: "notice", message: "Create a manual portfolio first." };
  return {
    kind: "route",
    route: {
      kind: "workflow",
      workflowId: "builtin:add-portfolio",
      title: tf("Add {symbol} to Portfolio", { symbol: ticker.metadata.ticker }),
      fields: workflow.fields,
      values: workflow.values,
      // The listing is chosen: what it holds is next, as on every way in that adds one.
      activeFieldId: "shares",
      submitLabel: "Add to Portfolio",
      pendingLabel: workflow.pendingLabel,
      pending: false,
      error: null,
      successBehavior: "close",
      payload: { kind: "builtin", actionId: "add-portfolio" },
      payloadMeta: openedListingMeta(workflow.listingKey),
    },
  };
}

/**
 * Set Portfolio Position for a listing that has just joined a portfolio with no shares, on its Shares field. Esc
 * leaves it in the portfolio as it was added; nothing is saved until the form is.
 */
export function buildPortfolioPositionOfferRoute(
  ticker: TickerRecord,
  portfolioId: string,
  state: AppState,
): FormRouteResult {
  const route = buildSetPortfolioPositionRoute(state.config, {
    activeCollectionId: portfolioId,
    activeTicker: ticker,
    activeQuoteCurrency: loadedQuoteCurrency(state, ticker),
  });
  const portfolio = state.config.portfolios.find((entry) => entry.id === portfolioId);
  if (!route || !portfolio) return { kind: "none" };
  return {
    kind: "route",
    route: {
      ...route,
      description: [tf("{symbol} is in {portfolio} with no position yet. Enter what you hold to track its value and P&L, or press Esc to skip.", {
        // As the portfolio's table names it: AAA:ASX in a book of US names.
        symbol: listedSymbol(ticker, tickerDisplayName(ticker), listHomeMarket(
          [...state.tickers.values()].filter((row) => row.metadata.portfolios.includes(portfolioId)),
        )),
        portfolio: portfolio.name,
      })],
      activeFieldId: "shares",
    },
  };
}

export function buildPaneTemplateFormRoute(
  pluginRegistry: PluginRegistry,
  templateId: string,
  arg: string | undefined,
  state: AppState,
  createOptions?: PaneTemplateCreateOptions,
): FormRouteResult {
  const template = pluginRegistry.paneTemplates.get(templateId);
  if (!template) return { kind: "none" };
  const requiresTicker = (template.shortcut?.argPlaceholder === "ticker" || template.shortcut?.argKind === "ticker")
    && !template.shortcut?.argOptional;
  const route = buildPaneTemplateWorkflowRoute({
    activeTicker: (requiresTicker ? commandPromptTicker(state)?.symbol : null) ?? getFocusedTickerSymbol(state),
    arg,
    template,
  });
  return {
    kind: "route",
    route: createOptions ? { ...route, payloadMeta: { ...route.payloadMeta, createOptions } } : route,
  };
}
