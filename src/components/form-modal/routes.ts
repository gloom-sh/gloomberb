import type { QuickAddListing } from "../../tickers/collection-listings";
import { isManualPortfolio } from "../../portfolio/mutations";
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
import { isExternalTemplateOwner } from "../command-bar/pane-templates/items";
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

/**
 * A listing as the portfolio's table names it with the listing among its rows: AAA:ASX in a book of US names, AAA
 * in an Australian one. Only the title says it; the Ticker field keeps the key, which is what saving matches.
 */
function listingInPortfolio(state: AppState, ticker: TickerRecord, portfolioId: string): string {
  const rows = [...state.tickers.values()].filter((row) => (
    row.metadata.ticker !== ticker.metadata.ticker && row.metadata.portfolios.includes(portfolioId)
  ));
  return listedSymbol(ticker, tickerDisplayName(ticker), listHomeMarket([...rows, ticker]));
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
  openedListing?: QuickAddListing,
): FormRouteResult {
  if (openedListing && !state.config.portfolios.some(p => p.id === portfolioId && isManualPortfolio(p))) {
    return { kind: "notice", message: "Choose a manual portfolio." };
  }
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
      title: tf("Add {symbol} to Portfolio", { symbol: listingInPortfolio(state, ticker, String(workflow.values.portfolioId ?? "")) }),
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
      payloadMeta: openedListing
        ? { listingKey: workflow.listingKey, openedTicker: structuredClone(ticker), openedListing: structuredClone(openedListing) }
        : openedListingMeta(workflow.listingKey),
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
  // A book gone by the time the form opens is not swapped for another.
  if (!route || !state.config.portfolios.some((entry) => entry.id === portfolioId)) return { kind: "none" };
  return {
    kind: "route",
    route: {
      ...route,
      // The fields name the book; the title names the listing, so the line only says what is next.
      title: tf("Set {symbol} Position", { symbol: listingInPortfolio(state, ticker, portfolioId) }),
      description: ["No position yet. Enter what you hold, or Esc to skip."],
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
  const route: FormRoute = buildPaneTemplateWorkflowRoute({
    activeTicker: (requiresTicker ? commandPromptTicker(state)?.symbol : null) ?? getFocusedTickerSymbol(state),
    arg,
    template,
  });
  if (isExternalTemplateOwner(pluginRegistry.getPaneTemplatePluginId(templateId))) {
    // The host can add a ticker prompt alongside the plugin's own wizard fields.
    route.externalWizardFields = template.wizard?.filter((step) => step.type !== "info").map((step) => step.key) ?? [];
  }
  return {
    kind: "route",
    route: createOptions ? { ...route, payloadMeta: { ...route.payloadMeta, createOptions } } : route,
  };
}
