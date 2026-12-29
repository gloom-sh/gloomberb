import type { TickerRecord } from "../../../types/ticker";
import { type LayoutConfig, type PaneBinding, type PaneInstanceConfig, TICKER_RESEARCH_PANE_ID } from "../../../types/config";
import type { PaneSettingField, PaneTemplateContext, PaneTemplateCreateOptions, PaneTemplateInstanceConfig, PaneTemplateDef } from "../../../types/plugin";
import { getFocusedCollectionId, getFocusedTickerSymbol } from "../../../state/app/context";
import { commandPromptTicker } from "../../../layout/selected-ticker";
import {
  reconcileBoundListing,
  resolveInstrumentForPane,
  resolveListingForPane,
  tickerForInstrument,
  type ListingQuoteIdentity,
} from "../../../core/state/app/instrument";
import { resolveTickerOpenTarget, tickerOpenFailureMessage } from "../../../tickers/open-target";
import { instrumentFromTicker } from "../../../market-data/request-types";
import { getSharedMarketDataCoordinator } from "../../../market-data/coordinator";
import { resolveEntryData } from "../../../market-data/selectors";
import { scopedBrokerContractIdentityKey } from "../../../utils/instrument-identity";
import { tickerSelectionFromSearchResult } from "../../../tickers/selection";
import { tickerInstrumentLabel } from "../../../tickers/instrument-label";
import { knownInstrumentOfTicker, uncoveredInstrumentKind, uncoveredInstrumentMessage } from "../../../tickers/instrument-coverage";
import type { PluginRegistry } from "../../../plugins/registry";
import type { HostPaneTemplateCreateOptions } from "../../../plugins/registry/host-actions";
import { PluginOffError } from "../../../plugins/plugin-off";
import { PANE_LOCK_SETTING_KEY, setPaneLocked, updatePaneInstance, updateTickerListPane, setPaneSettings } from "../../../pane-settings";
import { cleanPortfolioPaneSettings, resolvePortfolioPaneCollectionId } from "../../../plugins/builtin/portfolio/portfolio-list/settings";
import {
  DEFAULT_RELATIONSHIP_SECOND_SYMBOL,
  RELATIONSHIP_GRAPH_PANE_ID,
  buildRelationshipGraphPaneTitle,
} from "../../../plugins/builtin/quant/correlation/relationship/model";
import { QUOTE_MONITOR_MAX_TICKERS } from "../../../tickers/list";
import { buildQuoteMonitorPaneTitle, matchesQuoteMonitorSymbols } from "../../../plugins/builtin/equities/ticker-detail/settings";
import { getPaneTemplateDisplayLabel, paneTemplateArgError } from "../pane-templates/items";
import { automationActive, describeUsageFunction, recordFunctionOpen } from "../../../telemetry/usage-counts";
import { keysClearedByChange } from "./fields";
import { findReusablePaneInstance, retargetPaneInstance, withFreeTickerInstanceId } from "./pane-reuse";
import { optionPaneState, optionSettings } from "../../../cli/pane-functions/options";
import { qualifyBareNumericForExchange } from "../../../sources/listing-symbols";
import {
  resolveTickerInputOrThrow,
  prepareTickerListInput,
  resolveTickerListInput,
  findPopulatedWatchlist,
  type PreparedTickerList,
  type SharedWorkflowDeps,
  type ResolvedTickerInput,
} from "./tickers";

export {
  applyCollectionMembershipChange,
  getCollectionTargetOptions,
  resolvePreferredCollectionTarget,
  resolveSoleCollectionTarget,
  resolveTickerInput,
  resolveTickerInputOrThrow,
  prepareTickerListInput,
  resolveTickerListInput,
  type CollectionKind,
  type CollectionMembershipAction,
  type SharedWorkflowDeps,
} from "./tickers";

interface CreatePaneTemplateDeps extends SharedWorkflowDeps {
  buildPaneInstance: (
    paneType: string,
    options?: {
      title?: string;
      binding?: PaneBinding;
      params?: Record<string, string>;
      settings?: Record<string, unknown>;
      instanceId?: string;
    },
  ) => PaneInstanceConfig | null;
  placePaneInstance: (
    instance: PaneInstanceConfig,
    paneDef: NonNullable<ReturnType<PluginRegistry["panes"]["get"]>>,
    options?: PaneTemplateInstanceConfig,
  ) => void;
}

interface ApplyPaneSettingDeps extends SharedWorkflowDeps {
  persistLayout: (layout: LayoutConfig, options?: { pushHistory?: boolean }) => void;
}

function loadedQuoteIdentity(
  symbol: string | null | undefined,
  ticker: PaneTemplateCreateOptions["ticker"],
  instrument: PaneTemplateCreateOptions["instrument"],
  listing: PaneTemplateCreateOptions["listing"],
): ListingQuoteIdentity | null {
  const coordinator = getSharedMarketDataCoordinator();
  if (!coordinator || !symbol || instrument === undefined) return null;
  const scopedTicker = ticker ? tickerForInstrument(ticker, instrument, listing) : null;
  const ref = instrument
    ? {
      symbol,
      exchange: listing?.exchange || instrument.exchange || ticker?.metadata.exchange || "",
      brokerId: instrument.brokerId,
      brokerInstanceId: instrument.brokerInstanceId,
      instrument,
    }
    : scopedTicker
      ? instrumentFromTicker(scopedTicker, symbol)
      : listing?.exchange
        ? { symbol, exchange: listing.exchange, instrument: null }
        : null;
  if (!ref) return null;
  const quote = resolveEntryData(coordinator.getQuoteEntry(ref));
  const snapshot = resolveEntryData(coordinator.getSnapshotEntry(ref));
  const snapshotQuote = snapshot?.quote;
  const meta = snapshot?.quoteMetadata;
  if (!quote && !snapshotQuote && !meta) return null;
  return {
    instrumentType: quote?.instrumentType ?? snapshotQuote?.instrumentType ?? meta?.instrumentType,
    currency: quote?.currency ?? snapshotQuote?.currency ?? meta?.currency,
    listingExchangeName: quote?.listingExchangeName ?? snapshotQuote?.listingExchangeName ?? meta?.listingExchangeName,
    exchangeName: quote?.exchangeName ?? snapshotQuote?.exchangeName,
  };
}

/**
 * Patch only reconciled instrument type and missing currency onto the saved ticker record passed
 * to template guards, leaving broker_contracts, positions, name and exchange untouched.
 */
function reconcileTemplateTicker(
  ticker: TickerRecord,
  instrument: PaneTemplateCreateOptions["instrument"],
  listing: PaneTemplateCreateOptions["listing"],
  quote: ListingQuoteIdentity | null,
): TickerRecord {
  const scoped = instrument !== undefined ? tickerForInstrument(ticker, instrument, listing, quote) : null;
  if (!scoped) return ticker;
  const nextCategory = scoped.metadata.assetCategory;
  const nextCurrency = ticker.metadata.currency?.trim() ? ticker.metadata.currency : scoped.metadata.currency;
  if (nextCategory === ticker.metadata.assetCategory && nextCurrency === ticker.metadata.currency) {
    return ticker;
  }
  return {
    ...ticker,
    metadata: {
      ...ticker.metadata,
      assetCategory: nextCategory,
      currency: nextCurrency,
    },
  };
}

async function resolvePaneTemplateOptions(
  template: PaneTemplateDef,
  options: PaneTemplateCreateOptions | undefined,
  deps: SharedWorkflowDeps,
  /** The list the command bar read and has not saved. */
  tickerList?: PreparedTickerList,
): Promise<{
  context: PaneTemplateContext;
  resolvedOptions: PaneTemplateCreateOptions | undefined;
  nameCollisionHint?: string;
  commitTickers?: () => Promise<void>;
}> {
  const state = deps.getState();
  const focusedSymbol = getFocusedTickerSymbol(state);
  // A required ticker follows the prompt, including a linked desk the focused
  // pane does not hold. An optional ticker stays unbound unless one was named.
  const requiresTicker = (template.shortcut?.argPlaceholder === "ticker" || template.shortcut?.argKind === "ticker")
    && !template.shortcut?.argOptional;
  const prompt = requiresTicker ? commandPromptTicker(state) : null;
  const tickerRootId = prompt?.rootInstanceId ?? state.focusedPaneId;
  const baseContext: PaneTemplateContext = {
    config: state.config,
    layout: state.config.layout,
    focusedPaneId: state.focusedPaneId,
    activeTicker: prompt?.symbol ?? focusedSymbol,
    activeInstrument: tickerRootId ? resolveInstrumentForPane(state, tickerRootId)?.instrument : undefined,
    activeListing: tickerRootId ? resolveListingForPane(state, tickerRootId) : undefined,
    activeCollectionId: getFocusedCollectionId(state),
  };

  let resolvedOptions = options;
  let nameCollisionHint: string | undefined;
  let commitTickers = tickerList?.commit;
  // Templates whose ticker is optional (JOBS, CALLS, CDS) open market-wide when
  // nothing was named, so they must not resolve a ticker at all: there is no
  // input to match, and silently falling back to the active ticker would bind a
  // pane the caller deliberately left unbound.
  // INS opens its own view without one (the market's insider buying) when
  // nothing is named and no ticker is active; with one active it opens on it.
  const tickerNamed = !!(resolvedOptions?.symbol?.trim() || resolvedOptions?.arg?.trim() || resolvedOptions?.ticker);
  const opensWithoutTicker = !!template.shortcut?.argOptional || (!!template.shortcut?.openWithoutArg && !baseContext.activeTicker);
  // A ticker function that also takes several (INS MO,PM,LMT) opens on the list as given; one of them is its ticker.
  const listed = resolvedOptions?.symbols?.length ?? 0;
  const resolvesTicker = template.shortcut?.argPlaceholder === "ticker" && listed <= 1 && (tickerNamed || !opensWithoutTicker);
  const rawNamed = resolvedOptions?.symbol ?? (listed === 1 ? resolvedOptions?.symbols?.[0] : undefined) ?? resolvedOptions?.arg;
  const named = rawNamed && template.shortcut?.defaultNumericExchange
    ? qualifyBareNumericForExchange(rawNamed, template.shortcut.defaultNumericExchange) ?? rawNamed
    : rawNamed;
  if (resolvesTicker) {
    if (resolvedOptions?.instrument === null && !resolvedOptions.ticker) {
      const publicQuery = named ?? baseContext.activeTicker ?? "";
      const publicTarget = await resolveTickerOpenTarget({ query: publicQuery,
        tickers: state.tickers, tickerRepository: deps.tickerRepository, dataProvider: deps.dataProvider, publicOnly: true });
      if (!publicTarget) throw new Error(tickerOpenFailureMessage(publicQuery.trim().toUpperCase()));
      deps.dispatch({ type: "UPDATE_TICKER", ticker: publicTarget.ticker });
      if (publicTarget.created) deps.pluginRegistry.events.emit("ticker:added", { symbol: publicTarget.symbol, ticker: publicTarget.ticker });
      resolvedOptions = { ...resolvedOptions, symbol: publicTarget.symbol, ticker: publicTarget.ticker, listing: resolvedOptions.listing ?? publicTarget.listing };
    }
    const requested = named;
    const activeTicker = baseContext.activeTicker && baseContext.activeInstrument !== undefined
      && (!requested || requested === baseContext.activeTicker) ? state.tickers.get(baseContext.activeTicker) : undefined;
    const resolvedTicker: Pick<ResolvedTickerInput, "symbol" | "ticker" | "instrument" | "listing" | "nameCollisionHint"> = resolvedOptions?.ticker && resolvedOptions.ticker.metadata.ticker === resolvedOptions.symbol
      ? { symbol: resolvedOptions.symbol, ticker: resolvedOptions.ticker }
      : activeTicker ? { symbol: activeTicker.metadata.ticker, ticker: activeTicker }
      : await resolveTickerInputOrThrow(
      named,
      baseContext.activeTicker,
      baseContext.activeCollectionId,
      tickerList?.lookup ?? deps,
      { preserveListingKey: true, includeNameCollisionHint: !!named },
    );
    nameCollisionHint = resolvedTicker.nameCollisionHint;
    resolvedOptions = {
      ...resolvedOptions,
      symbol: resolvedTicker.symbol,
      ticker: resolvedTicker.ticker,
      searchResult: null,
      instrument: resolvedOptions?.instrument !== undefined ? resolvedOptions.instrument
        : resolvedOptions?.searchResult ? tickerSelectionFromSearchResult(resolvedOptions.searchResult).instrument
        : resolvedTicker.instrument !== undefined ? resolvedTicker.instrument
        : resolvedTicker.symbol === baseContext.activeTicker && baseContext.activeInstrument !== undefined ? baseContext.activeInstrument
        : instrumentFromTicker(resolvedTicker.ticker)?.instrument,
      listing: resolvedOptions?.listing ?? tickerSelectionFromSearchResult(resolvedOptions?.searchResult ?? undefined).listing
        ?? resolvedTicker.listing
        ?? (resolvedTicker.symbol === baseContext.activeTicker ? baseContext.activeListing : undefined),
    };
  } else if (template.shortcut?.argPlaceholder === "tickers") {
    const rawInput = resolvedOptions?.arg ?? resolvedOptions?.values?.tickers ?? "";
    const opensEmpty = !String(rawInput).trim() && (template.shortcut?.openWithoutArg || resolvedOptions?.symbols?.length === 0);
    const list: PreparedTickerList = tickerList ?? (opensEmpty
      ? { symbols: [] }
      : await prepareTickerListInput(rawInput, baseContext.activeCollectionId, deps, template.shortcut?.keepArgToken,
        {
          minimum: template.headless?.argument.minimum,
          maximum: template.headless?.argument.maximum,
          paneId: template.paneId,
          // The command bar already announced the list when it passed resolved symbols.
          onTruncated: template.paneId === "quote-monitor" && !listed
            ? (note) => { nameCollisionHint = note; }
            : undefined,
        }));
    commitTickers = list.commit;
    resolvedOptions = {
      ...resolvedOptions,
      arg: rawInput,
      symbols: list.symbols,
    };
  }

  const activeTicker = resolvedOptions?.symbol ?? baseContext.activeTicker;
  const activeInstrument = resolvedOptions?.instrument !== undefined ? resolvedOptions.instrument
    : !resolvedOptions?.symbol || resolvedOptions.symbol === baseContext.activeTicker ? baseContext.activeInstrument : undefined;
  const rawActiveListing = resolvedOptions?.listing
    ?? (!resolvedOptions?.symbol || resolvedOptions.symbol === baseContext.activeTicker ? baseContext.activeListing : undefined);
  const rawTicker = resolvedOptions?.ticker ?? (activeTicker ? state.tickers.get(activeTicker) ?? undefined : undefined);
  const quoteIdentity = loadedQuoteIdentity(activeTicker, rawTicker, activeInstrument, rawActiveListing);
  const activeListing = reconcileBoundListing(rawActiveListing, rawTicker, quoteIdentity);
  if (resolvedOptions) {
    const nextTicker = resolvedOptions.ticker
      ? reconcileTemplateTicker(resolvedOptions.ticker, activeInstrument, activeListing, quoteIdentity)
      : resolvedOptions.ticker;
    const nextListing = resolvedOptions.listing ? activeListing : resolvedOptions.listing;
    if (nextTicker !== resolvedOptions.ticker || nextListing !== resolvedOptions.listing) {
      resolvedOptions = {
        ...resolvedOptions,
        ...(nextTicker !== undefined ? { ticker: nextTicker } : {}),
        ...(nextListing !== undefined ? { listing: nextListing } : {}),
      };
    }
  }

  const context: PaneTemplateContext = {
    ...baseContext,
    activeTicker,
    activeInstrument,
    activeListing,
  };

  return {
    context,
    resolvedOptions,
    nameCollisionHint,
    commitTickers,
  };
}

/**
 * Why a function with company data refused a ticker it has none for, as `fn`
 * says it: "INS covers companies only, and ^VIX is an index." Null for any
 * other refusal.
 */
function uncoveredTemplateMessage(
  template: PaneTemplateDef,
  registry: Pick<PluginRegistry, "panes">,
  options: PaneTemplateCreateOptions | undefined,
): string | null {
  const covered = registry.panes.get(template.paneId)?.instruments;
  const symbol = options?.ticker?.metadata.ticker ?? options?.symbol;
  if (!covered?.length || !symbol) return null;
  const instrument = knownInstrumentOfTicker(symbol, options?.ticker);
  if (!instrument || !uncoveredInstrumentKind(covered, instrument.kind)) return null;
  return uncoveredInstrumentMessage(template.shortcut?.prefix ?? getPaneTemplateDisplayLabel(template), covered, instrument);
}

export async function createPaneTemplateOrThrow(
  templateId: string,
  hostOptions: HostPaneTemplateCreateOptions | undefined,
  deps: CreatePaneTemplateDeps,
): Promise<void> {
  const template = deps.pluginRegistry.paneTemplates.get(templateId);
  if (!template) {
    throw new Error(`Unknown pane template "${templateId}".`);
  }
  const { tickerList, ...rest } = hostOptions ?? {};
  const options: PaneTemplateCreateOptions | undefined = hostOptions && rest;
  // Read before the first await: automation that started this open may have
  // finished by the time the pane is placed.
  const openedByUser = !automationActive();

  const state = deps.getState();
  const pluginId = deps.pluginRegistry.getPaneTemplatePluginId(templateId);
  // The template's plugin, or the plugin of the pane it opens (CHOKE opens a
  // chart): a pane of a switched-off plugin would be added hidden.
  const disabledOwner = deps.pluginRegistry.getDisabledPaneTemplateOwner(templateId, state.config.disabledPlugins);
  if (disabledOwner) throw new PluginOffError(disabledOwner, getPaneTemplateDisplayLabel(template));

  const { context, resolvedOptions, nameCollisionHint, commitTickers } = await resolvePaneTemplateOptions(template, options, deps, tickerList);
  const finishOpen = () => {
    if (!openedByUser) return;
    if (nameCollisionHint) deps.pluginRegistry.notify({ body: nameCollisionHint, type: "info" });
    countTemplateOpen(template, pluginId, deps);
  };

  // A name the function knows nothing of opens nothing, rather than its default view.
  const argError = paneTemplateArgError(template, resolvedOptions?.arg, context);
  if (argError) {
    throw new Error(argError.detail ? `${argError.message}. ${argError.detail}.` : `${argError.message}.`);
  }

  if (template.canCreate && !template.canCreate(context, resolvedOptions)) {
    throw new Error(uncoveredTemplateMessage(template, deps.pluginRegistry, resolvedOptions)
      ?? `Can't create ${getPaneTemplateDisplayLabel(template).toLowerCase()} right now.`);
  }

  const createInstanceResult = await template.createInstance?.(context, resolvedOptions);
  if (createInstanceResult === null) {
    return;
  }
  let spec = createInstanceResult ?? {};
  // A word's preset options over what the template opens with, as `fn` applies them:
  // `PDUFA` sets CATL's type, `runway` the FA statement its view state names. An
  // option that names view state sets only that, so the open FA window on the ticker is the one used.
  const preset = resolvedOptions?.preset ?? {};
  const presetState = optionPaneState(preset);
  const presetSettings = optionSettings(Object.fromEntries(Object.entries(preset)
    .filter(([key, value]) => Object.keys(optionPaneState({ [key]: value })).length === 0)));
  if (Object.keys(presetSettings).length > 0) spec = { ...spec, settings: { ...spec.settings, ...presetSettings } };
  const applyPresetState = (instanceId: string) => {
    if (Object.keys(presetState).length > 0) deps.dispatch({ type: "UPDATE_PANE_STATE", paneId: instanceId, patch: presetState });
  };
  if (spec.binding?.kind === "fixed" && spec.binding.symbol === context.activeTicker && context.activeInstrument !== undefined) {
    const instrument = spec.binding.instrument !== undefined ? spec.binding.instrument : context.activeInstrument;
    const listing = spec.binding.listing ?? context.activeListing;
    const label = tickerInstrumentLabel(spec.binding.symbol, instrument);
    spec = { ...spec, binding: { ...spec.binding, instrument, ...(listing ? { listing } : {}) },
      ...(spec.instanceId && instrument ? { instanceId: `${spec.instanceId}:${encodeURIComponent(scopedBrokerContractIdentityKey(instrument))}` } : {}),
      ...(spec.title?.endsWith(spec.binding.symbol) ? { title: spec.title.slice(0, -spec.binding.symbol.length) + label } : {}),
    };
  }

  const paneDef = deps.pluginRegistry.panes.get(template.paneId);
  if (!paneDef) {
    throw new Error(`Unknown pane "${template.paneId}".`);
  }

  const { focusedPaneId } = deps.getState();
  const findPane = () => {
    const { layout } = deps.getState().config;
    const { instances } = layout;
    const paneSpec = withFreeTickerInstanceId(instances, template.paneId, spec);
    const existing = options?.forceNewPane ? undefined : findReusablePaneInstance(
      instances,
      template,
      deps.pluginRegistry.paneTemplates,
      paneSpec,
      { focusedPaneId, paneDef },
    );
    if (existing) return { existing, retargeted: retargetPaneInstance(existing, paneSpec), layout };

    const instance = deps.buildPaneInstance(template.paneId, {
      // A stable id another pane type already holds would collide, so the new pane picks its own.
      instanceId: instances.some((entry) => entry.instanceId === paneSpec.instanceId) ? undefined : paneSpec.instanceId,
      title: paneSpec.title,
      binding: paneSpec.binding,
      params: paneSpec.params,
      settings: paneSpec.settings,
    });
    if (!instance) {
      throw new Error("Open a matching ticker or collection context first.");
    }
    return { instance, paneSpec };
  };
  let pane = findPane();
  if (commitTickers) {
    await commitTickers();
    // Panes can move, open or close while the tickers are saved.
    pane = findPane();
  }

  if (pane.existing) {
    const { existing, retargeted, layout } = pane;
    const nextLayout = retargeted ? updatePaneInstance(layout, existing.instanceId, () => retargeted) : undefined;
    if (nextLayout) deps.pluginRegistry.updateLayout(nextLayout);
    applyPresetState(existing.instanceId);
    // React can batch the layout update and focus. Bringing a floating pane to
    // the front must use its retargeted settings, not the preceding render.
    deps.pluginRegistry.focusPane(existing.instanceId, nextLayout);
    finishOpen();
    return;
  }

  applyPresetState(pane.instance.instanceId);
  deps.placePaneInstance(pane.instance, paneDef, pane.paneSpec);
  finishOpen();
}

/** Every pane template the user opens, from the command bar, a menu or another pane, passes here. */
function countTemplateOpen(template: PaneTemplateDef, pluginId: string | undefined, deps: CreatePaneTemplateDeps): void {
  recordFunctionOpen(describeUsageFunction(deps.pluginRegistry, pluginId, template.shortcut?.prefix));
}

export async function applyPaneSettingFieldValue(
  targetId: string,
  field: PaneSettingField,
  value: unknown,
  deps: ApplyPaneSettingDeps,
  options?: { pushHistory?: boolean },
): Promise<void> {
  if (field.type === "action") {
    throw new Error("Pane setting actions cannot be applied as values.");
  }
  const descriptor = deps.pluginRegistry.resolvePaneSettings(targetId);
  if (!descriptor) {
    throw new Error("This pane does not expose settings.");
  }

  const state = deps.getState();
  const shouldPushHistory = options?.pushHistory !== false;

  // The lock lives on the pane instance, not in pane settings, so it never
  // reaches a plugin's `applyValue`.
  if (field.key === PANE_LOCK_SETTING_KEY) {
    deps.persistLayout(
      setPaneLocked(state.config.layout, targetId, value === true),
      { pushHistory: shouldPushHistory },
    );
    return;
  }

  const clearOnChange = Object.fromEntries(
    keysClearedByChange(field.clearOnChange, descriptor.context.settings[field.key], value).map((key) => [key, ""]),
  );

  if (field.storage === "plugin") {
    if (!descriptor.pluginId) {
      throw new Error("This pane setting is not owned by a plugin.");
    }
    await deps.pluginRegistry.setConfigStates(descriptor.pluginId, {
      ...clearOnChange,
      [field.key]: value,
    });
    return;
  }

  if (descriptor.pane.paneId === "quote-monitor" && (field.key === "symbol" || field.key === "symbolsText")) {
    const rawQuery = typeof value === "string" ? value.trim() : "";
    // Removing a comma can turn the same ticker tokens into a watchlist name.
    const shown = descriptor.settingsDef.values?.symbolsText;
    if (rawQuery && typeof shown === "string" && rawQuery === shown.trim()) return;
    if (matchesQuoteMonitorSymbols(descriptor.pane.settings, rawQuery) && !findPopulatedWatchlist(rawQuery, state)) return;
    let notice: string | undefined;
    const symbols = await resolveTickerListInput(rawQuery, null, deps, undefined, {
      maximum: QUOTE_MONITOR_MAX_TICKERS,
      paneId: descriptor.pane.paneId,
      onTruncated: (note) => { notice = note; },
    });
    const primarySymbol = symbols[0]!;
    const nextLayout = updateTickerListPane(state.config.layout, targetId, {
      title: buildQuoteMonitorPaneTitle(symbols),
      symbols,
      primarySymbol,
      settings: { symbol: primarySymbol },
    });
    deps.persistLayout(nextLayout, { pushHistory: shouldPushHistory });
    if (notice) deps.pluginRegistry.notify?.({ body: notice, type: "info" });
    return;
  }

  if (descriptor.pane.paneId === RELATIONSHIP_GRAPH_PANE_ID && field.key === "symbolsText") {
    const rawInput = typeof value === "string" ? value : "";
    const { symbols, commit } = await prepareTickerListInput(
      rawInput,
      descriptor.context.activeCollectionId,
      deps,
    );
    if (symbols.length > 2) {
      throw new Error("Enter one or two tickers.");
    }
    await commit?.();
    const pair: [string, string] = [symbols[0]!, symbols[1] ?? DEFAULT_RELATIONSHIP_SECOND_SYMBOL];
    const nextLayout = updateTickerListPane(state.config.layout, targetId, {
      title: buildRelationshipGraphPaneTitle(pair),
      symbols: pair,
      primarySymbol: pair[0],
    });
    deps.persistLayout(nextLayout, { pushHistory: shouldPushHistory });
    return;
  }

  const currentSettings = {
    ...(descriptor.rawSettings ?? descriptor.context.settings),
    ...clearOnChange,
  };
  let nextSettings: Record<string, unknown> = descriptor.settingsDef.applyValue
    ? await descriptor.settingsDef.applyValue(
      currentSettings,
      field,
      value,
      descriptor.context,
    )
    : { ...currentSettings, [field.key]: value };

  if (descriptor.pane.paneId === "portfolio-list") {
    nextSettings = cleanPortfolioPaneSettings(nextSettings);
  }

  if (descriptor.pane.paneId === TICKER_RESEARCH_PANE_ID && field.key === "hideTabs" && value === true) {
    const lockedTabId = typeof descriptor.context.paneState.activeTabId === "string"
      ? descriptor.context.paneState.activeTabId
      : "overview";
    nextSettings.lockedTabId = lockedTabId;
  }

  let nextLayout = setPaneSettings(state.config.layout, targetId, nextSettings);

  if (descriptor.pane.paneId === "portfolio-list") {
    const currentCollectionId = typeof descriptor.context.paneState.collectionId === "string"
      ? descriptor.context.paneState.collectionId
      : (descriptor.context.activeCollectionId ?? "");
    const displayedCollectionId = resolvePortfolioPaneCollectionId(
      state.config,
      descriptor.context.settings,
      currentCollectionId,
    );
    const nextCollectionId = resolvePortfolioPaneCollectionId(
      state.config,
      nextSettings,
      displayedCollectionId || currentCollectionId,
    );
    if (nextCollectionId) {
      nextLayout = updatePaneInstance(nextLayout, targetId, (instance) => ({
        ...instance,
        params: {
          ...(instance.params ?? {}),
          collectionId: nextCollectionId,
        },
      }));
      deps.dispatch({ type: "UPDATE_PANE_STATE", paneId: targetId, patch: { collectionId: nextCollectionId } });
    }
  }

  deps.persistLayout(nextLayout, { pushHistory: shouldPushHistory });
}
