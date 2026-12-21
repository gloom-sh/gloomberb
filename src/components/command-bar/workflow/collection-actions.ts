import { isCounterName } from "../../../tickers/search/mainland-names";
import { resolveCounterAdd } from "../../../cli/counter-add";
import { listingSnapshot, verifiedAddWithChoice } from "../../../cli/named-listings";
import { collectionDisplayName } from "../../../i18n/workspace-names";
import type { Dispatch } from "react";
import { apiClient } from "../../../api-client";
import { t, tf } from "../../../i18n";
import { teamCollectionLocalId } from "../../../team/collections";
import type { DataProvider } from "../../../types/data-provider";
import type { AppTickerRepositoryPort } from "../../../core/app-service-ports";
import type { PluginRegistry } from "../../../plugins/registry";
import type { AppAction, AppState } from "../../../state/app/context";
import type { Quote } from "../../../types/financials";
import type { TickerRecord } from "../../../types/ticker";
import { savedPositionListing } from "../../../tickers/listing-identity";
import { matchesListingChoice, savedChoice, type QuickAddListing } from "../../../tickers/collection-listings";
import {
  listingCreation, listingEdit, normalizedTickerListingKey, resolveListingCreation,
  sameListingIdentity, samePortfolioHolding, samePositionTarget, uniquePositionOwner, type ListingCreation,
} from "../../../tickers/collection-ownership";
import {
  buildBrokerProfileConfig,
  validateBrokerProfileValues,
} from "../../../brokers/profile-form";
import type { SignedInBroker } from "../../../brokers/signed-in/client";
import { removeBrokerProfile } from "../../../brokers/remove-profile";
import { connectSignedInBrokerProfile } from "../../../brokers/signed-in/connect";
import {
  addTickerToPortfolio,
  adoptFirstPositionCurrency,
  LotCostFxMergeError,
  createManualPortfolio as createManualPortfolioConfig,
  createManualWatchlist,
  deleteManualPortfolio,
  deleteWatchlist as deleteWatchlistConfig,
  hasOpenPortfolioPositions,
  isManualPortfolio,
  resolveManualPositionCurrency,
  positionQuantityLabel,
  setManualPortfolioPosition,
  validatePositionShares,
} from "../../../portfolio/mutations";
import { loadFuturesEntrySize } from "../../../portfolio/futures-terms";
import {
  FORM_COST_FX_WORDING, PositionCostFxError, readCostFxRate, readPurchaseDate, resolvePositionCostFx,
} from "../../../portfolio/cost-fx";
import { getManualPortfolioPositionPrefill } from "../../../portfolio/manual-lots";
import { resolvePortfolioTotalsCurrency } from "../../../portfolio/totals-currency";
import { createBaseConverter } from "../../../cli/base-converter";
import { heldCurrencyUnit } from "../../../utils/currency-units";
import { readBaseCurrency } from "../../../utils/base-currency";
import { listingEditConflict } from "../../../data/ticker-writes";
import { positionCostTermsPrefill, type PortfolioFormTicker, type PositionSource } from "./portfolio-position";
import { ambiguousQuantityProblem } from "../../../portfolio/position-quantity";
import type { CommandBarFieldValue } from "./types";
import type { WorkflowStringValues } from "./broker";
import { coerceFieldString } from "../helpers";
import { readTypedNumber } from "../../../utils/decimal-comma";
import { resolveTickerInputOrThrow } from "./ops";
import { resolveCollectionTicker, tickerListing } from "./collection-ticker";
import { displayTickerKey } from "../../../utils/exchanges";

export type CommandBarNotifyFn = (
  body: string,
  options?: { type?: "info" | "success" | "error" },
) => void;

export interface CommandBarCollectionWorkflowActions {
  connectBrokerProfile: (brokerId: string, values: WorkflowStringValues) => Promise<void>;
  /** Asks the user to connect `broker` (the form's connect step), then syncs its profile. */
  connectSignedInBroker: (broker: SignedInBroker) => Promise<boolean>;
  /** `currency` is the one it totals in, typed as a code; blank is the base currency. */
  createManualPortfolio: (name: string, owner?: CollectionOwner, currency?: string) => Promise<void>;
  createWatchlist: (name: string, owner?: CollectionOwner) => Promise<void>;
  deletePortfolio: (portfolioId: string) => Promise<void>;
  deleteWatchlist: (watchlistId: string) => Promise<void>;
  disconnectBrokerInstance: (instanceId: string) => Promise<void>;
  /** `listingKey` is the saved row the form opened on, kept while its Ticker field is unchanged. */
  setPortfolioPositionFromWorkflow: (
    values: Record<string, CommandBarFieldValue>,
    listingKey?: string,
    openedTicker?: PortfolioFormTicker,
    openedListing?: QuickAddListing,
    source?: PositionSource,
  ) => Promise<void>;
  addTickerMembershipFromWorkflow: (
    values: Record<string, CommandBarFieldValue>,
    listingKey?: string,
    openedTicker?: PortfolioFormTicker,
    openedListing?: QuickAddListing,
    source?: PositionSource,
  ) => Promise<void>;
}

export function createCommandBarCollectionWorkflowActions(options: {
  activeCollectionId: string | null;
  activeTickerSymbol: string | null;
  isFormOpen?: () => boolean;
  dataProvider: DataProvider;
  dispatch: Dispatch<AppAction>;
  getState: () => AppState;
  notify: CommandBarNotifyFn;
  persistConfig: (nextConfig: AppState["config"]) => void;
  pluginRegistry: PluginRegistry;
  /** Shows the connect step for a signed-in broker; the app's connect dialog when missing. */
  requestBrokerSignIn?: (broker: SignedInBroker) => Promise<boolean>;
  setActiveCollection: (collectionId: string) => void;
  tickerRepository: AppTickerRepositoryPort;
}): CommandBarCollectionWorkflowActions {
  const {
    activeCollectionId,
    activeTickerSymbol,
    dataProvider,
    dispatch,
    getState,
    notify,
    persistConfig,
    pluginRegistry,
    requestBrokerSignIn,
    setActiveCollection,
    tickerRepository,
  } = options;

  const buildWorkflowDeps = () => ({
    dataProvider,
    tickerRepository,
    pluginRegistry,
    dispatch,
    getState,
  });

  const commitCollectionDeletion = async (
    deletedId: string,
    deletedName: string,
    nextConfig: AppState["config"],
    tickers: Iterable<AppState["tickers"] extends Map<string, infer T> ? T : never>,
  ) => {
    for (const ticker of tickers) {
      await tickerRepository.saveTicker(ticker);
      dispatch({ type: "UPDATE_TICKER", ticker });
    }
    dispatch({ type: "SET_CONFIG", config: nextConfig });
    if (activeCollectionId === deletedId) {
      const fallback = nextConfig.portfolios[0]?.id || nextConfig.watchlists[0]?.id || "";
      if (fallback) setActiveCollection(fallback);
    }
    persistConfig(nextConfig);
    notify(`Deleted "${deletedName}".`, { type: "success" });
  };

  const revalidateOpenedListing = async (
    openedTicker: PortfolioFormTicker,
    openedListing: QuickAddListing | undefined,
    portfolioId: string,
  ) => {
    const metadata = openedTicker.metadata;
    try {
      const choice = openedListing ?? {
        key: normalizedTickerListingKey(openedTicker),
        name: metadata.name,
        savedSymbol: openedTicker.researchAlias,
        verify: { currency: metadata.currency, type: metadata.assetCategory, isin: metadata.isin },
      };
      const verified = await verifiedAddWithChoice(
        choice,
        tickerRepository,
        dataProvider,
        "portfolio",
        portfolioId,
      );
      // A form opened from an in-memory listing cannot move onto a row that
      // another terminal saved under a different storage key, such as its
      // exchange-qualified symbol, even when both name the same listing.
      const expectedSymbol = choice.savedSymbol ?? metadata.ticker;
      return verified?.ticker.metadata.ticker === expectedSymbol ? verified : null;
    } catch {
      return null;
    }
  };

  const resolveManualPortfolioAndTicker = async (
    values: Record<string, CommandBarFieldValue>,
    listingKey?: string,
    openedTicker?: PortfolioFormTicker,
    openedListing?: QuickAddListing,
    source?: PositionSource,
  ) => {
    const currentState = getState();
    const portfolioId = coerceFieldString(values.portfolioId).trim();
    const portfolio = currentState.config.portfolios.find((entry) => entry.id === portfolioId);
    if (!portfolio || !isManualPortfolio(portfolio)) throw new Error("Choose a manual portfolio.");
    const typed = coerceFieldString(values.ticker);
    if (openedListing && (!openedTicker || !listingKey || typed.trim() !== listingKey)) {
      throw new Error(t("Could not verify listing"));
    }
    // A saved holding stays bound to its own key, even if typing that symbol
    // would normally select a different instrument.
    const savedPosition = (base: TickerRecord) => {
      const symbol = base.metadata.ticker;
      if (savedPositionListing(base)?.conflict) throw new Error(t("Could not verify listing"));
      const canCommit = () => {
        if (options.isFormOpen && !options.isFormOpen()) return false;
        const live = getState();
        const row = live.tickers.get(symbol);
        if (!live.config.portfolios.some(entry => entry.id === portfolioId && isManualPortfolio(entry))) {
          throw new Error("Choose a manual portfolio.");
        }
        if (!row || !samePositionTarget(base, row, portfolioId)) {
          throw listingEditConflict(symbol);
        }
        return true;
      };
      const save = (next: TickerRecord) => tickerRepository.saveTicker(next, {
        kind: "saved-position", collectionId: portfolioId, base,
      });
      const beforeCommit = async () => {
        const rows = await listingSnapshot(tickerRepository, symbol);
        const durable = rows.get(symbol);
        if (!durable || !samePositionTarget(base, durable, portfolioId) || !uniquePositionOwner(rows, durable, portfolioId)) {
          throw listingEditConflict(symbol);
        }
        return base;
      };
      return { currentState, portfolio, ticker: base, canCommit, save, beforeCommit };
    };
    const liveAtSubmit = listingKey ? currentState.tickers.get(listingKey) : undefined;
    let opened: TickerRecord | undefined;
    let creation: ListingCreation | undefined;
    let confirmation: { choice: QuickAddListing; quote: Quote } | undefined;
    let fromResearch: ((rows: Map<string, TickerRecord>) => TickerRecord) | undefined;
    if (listingKey && typed.trim().toUpperCase() === listingKey.toUpperCase()) {
      const saved = currentState.tickers.get(listingKey);
      if (saved && openedTicker && (openedListing || !source) && !sameListingIdentity(saved, openedTicker)) {
        throw new Error(t("Could not verify listing"));
      }
      // An existing holding never becomes an in-memory create when a refresh drops it.
      if (!openedListing && !openedTicker?.researchAlias) {
        if (source === "saved" && (!saved || !openedTicker)) throw listingEditConflict(listingKey);
        if (saved) {
          if (source === "staged") throw listingEditConflict(listingKey);
          return savedPosition(openedTicker ?? saved);
        }
      }
      if (openedTicker) {
        const verified = await revalidateOpenedListing(openedTicker, openedListing, portfolio.id);
        if (!verified || !sameListingIdentity(verified.ticker, openedTicker)
          || (openedListing && !samePortfolioHolding(openedTicker, verified.ticker, portfolioId))) {
          throw new Error(t("Could not verify listing"));
        }
        // A research alias is a saved source, but its collection destination is new.
        if (!openedListing && openedTicker.researchAlias) {
          const expected = listingCreation(verified, "portfolio", portfolioId);
          creation = expected;
          fromResearch = rows => {
            const destination = resolveListingCreation(rows, openedTicker, expected);
            if (!destination) throw new Error(t("Could not verify listing"));
            return destination;
          };
          opened = fromResearch(getState().tickers);
        } else {
          if (source === "staged" && !openedListing && verified.choice.savedSymbol) throw listingEditConflict(listingKey);
          if (!verified.choice.savedSymbol) creation = listingCreation(verified, "portfolio", portfolioId);
          opened = verified.ticker;
          if (openedListing) confirmation = verified;
        }
      } else {
        opened = saved;
      }
    }
    const counter = isCounterName(typed) ? await resolveCounterAdd(typed, tickerRepository, dataProvider) : null;
    if (counter?.error) throw new Error(t("Could not verify listing"));
    let resolvedTicker = counter?.ticker ?? opened;
    if (!resolvedTicker) {
      // A manually changed ticker resolves independently of the original form row.
      const resolved = await resolveTickerInputOrThrow(typed, activeTickerSymbol, portfolio.id, buildWorkflowDeps());
      if (resolved.source === "local") return savedPosition(resolved.ticker);
      resolvedTicker = resolved.ticker;
    }
    const commitListing = confirmation?.choice;
    const liveOwner = resolveCollectionTicker(
      resolvedTicker, getState().tickers, "portfolio", portfolio.id, commitListing?.savedSymbol,
    );
    if (tickerListing(resolvedTicker).conflict || tickerListing(liveOwner).conflict) {
      throw new Error(t("Could not verify listing"));
    }
    // Use the freshly verified repository copy for both kinds of AP save.
    // The terminal can still hold an older snapshot of the same symbol.
    const ticker = openedListing ? resolvedTicker : liveOwner;
    // Quote and cost lookups can outlive the form or the selected owner.
    // Recheck at the write boundary for both membership and position saves.
    const canCommit = (current = ticker) => {
      if (options.isFormOpen && !options.isFormOpen()) return false;
      if (tickerListing(current).conflict) throw new Error(t("Could not verify listing"));
      const live = getState();
      const saved = live.tickers.get(current.metadata.ticker);
      if (saved && tickerListing(saved).conflict) throw new Error(t("Could not verify listing"));
      if (!live.config.portfolios.some((entry) => entry.id === portfolioId && isManualPortfolio(entry))) {
        throw new Error("Choose a manual portfolio.");
      }
      if (fromResearch) fromResearch(live.tickers);
      else if (creation && !resolveListingCreation(live.tickers, current, creation)) {
        throw new Error(t("Could not verify listing"));
      }
      if (!commitListing) return true;
      if (liveAtSubmit && (!saved || !samePortfolioHolding(liveAtSubmit, saved, portfolioId))) {
        throw listingEditConflict(current.metadata.ticker);
      }
      const owner = resolveCollectionTicker(ticker, live.tickers, "portfolio", portfolioId, commitListing.savedSymbol);
      if (tickerListing(owner).conflict || !samePositionTarget(liveOwner, owner, portfolioId)
        || owner.metadata.ticker !== current.metadata.ticker || !matchesListingChoice(owner, commitListing)
        || !sameListingIdentity(owner, current)
        || !openedTicker || !sameListingIdentity(owner, openedTicker)) {
        throw new Error(t("Could not verify listing"));
      }
      return true;
    };
    const save = (next: TickerRecord, current: TickerRecord) =>
      tickerRepository.saveTicker(next, creation ?? (confirmation?.choice.savedSymbol
        ? listingEdit(confirmation, "portfolio", portfolio.id, current) : undefined));
    // Shares and blank membership confirmations use the same final read,
    // including the no-op which has no landing transaction of its own.
    const beforeCommit = async (membershipOnly = false) => {
      const noOp = membershipOnly && ticker.metadata.portfolios.includes(portfolioId);
      if (!confirmation && !creation && !noOp) return ticker;
      const rows = await listingSnapshot(tickerRepository, ticker.metadata.ticker, creation?.choice.savedSymbol);
      if (fromResearch) return fromResearch(rows);
      if (noOp) {
        const durable = rows.get(ticker.metadata.ticker);
        if (!durable || !samePositionTarget(ticker, durable, portfolioId)) throw listingEditConflict(ticker.metadata.ticker);
      }
      if (!confirmation || !openedTicker) {
        if (creation && !resolveListingCreation(rows, ticker, creation)) throw listingEditConflict(ticker.metadata.ticker);
        return ticker;
      }
      const { choice, quote } = confirmation;
      let latest: TickerRecord | null;
      try {
        latest = savedChoice(choice, rows, "portfolio", portfolioId, quote, choice.verify?.companyId);
      } catch {
        throw new Error(t("Could not verify listing"));
      }
      const current = latest ?? ticker;
      if (latest?.metadata.ticker !== choice.savedSymbol || (!latest && rows.has(ticker.metadata.ticker))
        || !matchesListingChoice(current, choice) || !sameListingIdentity(current, openedTicker)
        || !samePortfolioHolding(openedTicker, current, portfolioId)) {
        throw new Error(t("Could not verify listing"));
      }
      return current;
    };
    return { currentState, portfolio, ticker, canCommit, beforeCommit, save };
  };

  /** Lands on the synced profile's portfolio once a broker is connected. */
  const showConnectedBroker = (instanceId: string) => {
    const freshConfig = pluginRegistry.getConfig();
    dispatch({ type: "SET_CONFIG", config: freshConfig });
    const brokerTab = freshConfig.portfolios.find((portfolio) => portfolio.brokerInstanceId === instanceId);
    if (brokerTab) setActiveCollection(brokerTab.id);
    notify(t("Connected! Positions will sync automatically."), { type: "success" });
  };

  return {
    async connectBrokerProfile(brokerId, values) {
      const adapter = pluginRegistry.brokers.get(brokerId);
      if (!adapter) {
        throw new Error(`Unknown broker "${brokerId}".`);
      }

      const validationError = validateBrokerProfileValues(adapter, values);
      if (validationError) throw new Error(validationError);

      const brokerValues = buildBrokerProfileConfig(adapter, values);
      const instance = await pluginRegistry.createBrokerInstance(
        brokerId,
        adapter.name.trim(),
        brokerValues as Record<string, unknown>,
      );
      await pluginRegistry.syncBrokerInstance(instance.id);
      showConnectedBroker(instance.id);
    },

    async connectSignedInBroker(broker) {
      const connected = await connectSignedInBrokerProfile(broker, {
        getConfig: () => pluginRegistry.getConfig(),
        createBrokerInstance: (brokerType, label, values) => pluginRegistry.createBrokerInstance(brokerType, label, values),
        enableBrokerInstance: (instanceId) => pluginRegistry.updateBrokerInstance(instanceId, {}, { enabled: true }),
        connectBrokerProfile: (instance) => pluginRegistry.brokers.get(instance.brokerType)?.connect?.(instance) ?? Promise.resolve(),
        syncBrokerInstance: (instanceId) => pluginRegistry.syncBrokerInstance(instanceId),
        requestSignIn: requestBrokerSignIn,
      });
      if (!connected) return false;
      showConnectedBroker(connected.instance.id);
      return true;
    },

    async createManualPortfolio(name, owner, currency) {
      // A typed currency is checked as the base currency is: `eur` is EUR, a name or a typo is refused.
      const typed = currency?.trim() ?? "";
      const reading = typed ? readBaseCurrency(typed) : null;
      if (reading && !("code" in reading)) throw new Error(reading.error);
      const fixedCurrency = reading?.code;
      if (owner?.kind === "team") {
        const created = await createTeamCollectionAndWait(owner.teamId, "portfolio", name, fixedCurrency ?? getState().config.baseCurrency);
        setActiveCollection(created);
        notify(`Created team portfolio "${name.trim()}".`, { type: "success" });
        return;
      }
      const currentState = getState();
      const { config: nextConfig, portfolio } = createManualPortfolioConfig(
        currentState.config,
        name,
        currentState.config.baseCurrency,
        fixedCurrency ? { fixedCurrency } : {},
      );
      dispatch({ type: "SET_CONFIG", config: nextConfig });
      setActiveCollection(portfolio.id);
      persistConfig(nextConfig);
      notify(`Created portfolio "${portfolio.name}"${fixedCurrency ? ` in ${portfolio.currency}` : ""}.`, { type: "success" });
    },

    async createWatchlist(name, owner) {
      const currentState = getState();
      const trimmedName = name.trim();
      if (!trimmedName) {
        throw new Error("Watchlist name is required.");
      }
      if (owner?.kind === "team") {
        const created = await createTeamCollectionAndWait(owner.teamId, "watchlist", trimmedName);
        setActiveCollection(created);
        notify(`Created team watchlist "${trimmedName}".`, { type: "success" });
        return;
      }

      const newWatchlist = createManualWatchlist(trimmedName);
      const { id } = newWatchlist;
      // A second list under a name already there would share its id, and so its tickers: one list shown twice.
      const taken = currentState.config.watchlists.some((watchlist) =>
        watchlist.id === id || watchlist.name.toLowerCase() === trimmedName.toLowerCase());
      if (taken) throw new Error(`Watchlist "${trimmedName}" already exists.`);
      const nextConfig = {
        ...currentState.config,
        watchlists: [...currentState.config.watchlists, newWatchlist],
      };
      dispatch({ type: "SET_CONFIG", config: nextConfig });
      setActiveCollection(id);
      persistConfig(nextConfig);
      notify(`Created watchlist "${trimmedName}".`, { type: "success" });
    },

    async deleteWatchlist(watchlistId) {
      const currentState = getState();
      const { config: nextConfig, watchlist, tickers } = deleteWatchlistConfig(
        currentState.config,
        currentState.tickers.values(),
        watchlistId,
      );
      await commitCollectionDeletion(watchlistId, collectionDisplayName(watchlist, currentState.config), nextConfig, tickers);
    },

    async deletePortfolio(portfolioId) {
      const currentState = getState();
      const portfolio = currentState.config.portfolios.find((entry) => entry.id === portfolioId);
      if (!portfolio) throw new Error("Portfolio not found.");
      if (!isManualPortfolio(portfolio)) throw new Error("Broker-managed portfolios cannot be deleted here.");
      const result = deleteManualPortfolio(currentState.config, [...currentState.tickers.values()], portfolioId);
      await commitCollectionDeletion(portfolioId, collectionDisplayName(portfolio, currentState.config), result.config, result.tickers);
    },

    async setPortfolioPositionFromWorkflow(values, listingKey, openedTicker, openedListing, source) {
      const { currentState, portfolio, ticker, canCommit, beforeCommit, save } = await resolveManualPortfolioAndTicker(
        values, listingKey, openedTicker, openedListing, source,
      );

      // 18,50, 1.234,5 and 123.456 read as typed; 1,234 could be either reading and fails naming both.
      // Negative for a short; zero is no position. A future counts contracts, and the messages say so.
      const quantityLabel = positionQuantityLabel(ticker);
      const shares = readTypedNumber(coerceFieldString(values.shares), quantityLabel);
      // 1.250 could be 1,250 as well, and asks the same way.
      const lots = ambiguousQuantityProblem(coerceFieldString(values.shares).trim(), ticker, { label: quantityLabel });
      if (lots) throw new Error(lots);
      const sharesError = validatePositionShares(shares, quantityLabel);
      if (sharesError) {
        throw new Error(t(sharesError));
      }

      const avgCost = readTypedNumber(coerceFieldString(values.avgCost), "Avg Cost");
      if (!Number.isFinite(avgCost)) {
        throw new Error("Avg Cost must be a valid number.");
      }

      // A future is entered in contracts, sized by its terms; a cost typed as corn is quoted counts cents.
      const size = await loadFuturesEntrySize(ticker);
      const currency = resolveManualPositionCurrency(
        coerceFieldString(values.currency),
        ticker,
        portfolio,
        currentState.config.baseCurrency,
        size?.currency,
      );
      // Purchase Date and Cost FX behave as `position set --date/--cost-fx`. A field left as it opened keeps
      // what the lots have; one emptied clears it; a new date reads that day's FX close unless a rate is typed.
      const positionTickers = new Map(getState().tickers);
      positionTickers.set(ticker.metadata.ticker, ticker);
      const firstPosition = !hasOpenPortfolioPositions(portfolio.id, positionTickers.values());
      const config = getState().config;
      const valued = (firstPosition ? adoptFirstPositionCurrency(config, portfolio.id, currency) : null) ?? config;
      const portfolioCurrency = resolvePortfolioTotalsCurrency(
        valued.portfolios.find((entry) => entry.id === portfolio.id) ?? portfolio, valued.baseCurrency);
      const opened = positionCostTermsPrefill(getManualPortfolioPositionPrefill(ticker, portfolio.id).position, portfolioCurrency);
      const dateText = coerceFieldString(values.dateAcquired).trim();
      const rateText = coerceFieldString(values.costFx).trim();
      const dateAcquired = dateText === opened.dateAcquired ? undefined : dateText ? readPurchaseDate(dateText, FORM_COST_FX_WORDING) : null;
      const typedRate = rateText && rateText !== opened.costFx ? readCostFxRate(rateText, FORM_COST_FX_WORDING) : undefined;
      const toPortfolio = createBaseConverter(dataProvider, heldCurrencyUnit(portfolioCurrency).currency);
      let result: ReturnType<typeof setManualPortfolioPosition>;
      let current = ticker;
      try {
        const bought = await resolvePositionCostFx({
          date: dateAcquired ?? undefined, costFx: typedRate, history: apiClient,
          currency, portfolioCurrency, listing: ticker.metadata.ticker, wording: FORM_COST_FX_WORDING,
          // Today's rate, in the units the lot is held in: what a typed rate is checked against.
          todaysRate: async () => (await toPortfolio(1, heldCurrencyUnit(currency).currency))
            / heldCurrencyUnit(currency).divisor * heldCurrencyUnit(portfolioCurrency).divisor,
        });
        const costFx = bought ? bought.costFx : !rateText && opened.costFx ? null : undefined;
        current = await beforeCommit();
        if (!canCommit(current)) return;
        result = setManualPortfolioPosition(current, portfolio.id, {
          shares,
          avgCost,
          currency,
          ...(size ? { multiplier: size.multiplier } : {}),
          ...(dateAcquired !== undefined ? { dateAcquired } : {}),
          ...(costFx !== undefined ? { costFx } : {}),
        });
      } catch (error) {
        // The form shows one message: what is wrong, then what to give instead.
        if (error instanceof PositionCostFxError && error.details) throw new Error(`${error.message} ${error.details}`);
        if (error instanceof LotCostFxMergeError) throw new Error(`${error.message} Give its Cost FX or Purchase Date.`);
        throw error;
      }
      const saved = await save(result.ticker, current);
      // The valuation above was provisional. Another window can change the
      // portfolio or add a first holding while the ticker write is waiting.
      const latest = getState();
      const nextConfig = firstPosition && !hasOpenPortfolioPositions(portfolio.id, latest.tickers.values())
        ? adoptFirstPositionCurrency(latest.config, portfolio.id, currency) : null;
      dispatch({ type: "UPDATE_TICKER", ticker: saved ?? result.ticker });
      if (nextConfig) {
        dispatch({ type: "SET_CONFIG", config: nextConfig });
        persistConfig(nextConfig);
      }
      pluginRegistry.events.emit("host:portfolio-ticker-saved", {
        symbol: result.ticker.metadata.ticker,
        portfolioId: portfolio.id,
      });
      notify(tf('Set position for {symbol} in "{portfolio}".', {
        symbol: displayTickerKey(result.ticker.metadata.ticker),
        portfolio: collectionDisplayName(portfolio, currentState.config),
      }), { type: "success" });
    },

    async addTickerMembershipFromWorkflow(values, listingKey, openedTicker, openedListing, source) {
      const { currentState, portfolio, canCommit, beforeCommit, save } = await resolveManualPortfolioAndTicker(
        values, listingKey, openedTicker, openedListing, source,
      );
      const current = await beforeCommit(true);
      const result = addTickerToPortfolio(current, portfolio.id);
      if (!canCommit(current)) return;
      if (result.changed) {
        const saved = await save(result.ticker, current);
        dispatch({ type: "UPDATE_TICKER", ticker: saved ?? result.ticker });
      }

      pluginRegistry.events.emit("host:portfolio-ticker-saved", {
        symbol: result.ticker.metadata.ticker,
        portfolioId: portfolio.id,
      });
      notify(
        result.changed
          ? `Added ${result.ticker.metadata.ticker} to "${collectionDisplayName(portfolio, currentState.config)}".`
          : `${result.ticker.metadata.ticker} is already in "${collectionDisplayName(portfolio, currentState.config)}".`,
        { type: result.changed ? "success" : "info" },
      );
    },

    async disconnectBrokerInstance(instanceId) {
      const instance = getState().config.brokerInstances.find((entry) => entry.id === instanceId);
      if (!instance) {
        throw new Error(t("Broker profile not found."));
      }
      const removal = await removeBrokerProfile(instance, instance.label, (id) => pluginRegistry.removeBrokerInstance(id));
      notify(removal.message, { type: removal.accountKept ? "info" : "success" });
    },
  };
}

type CollectionOwner = { kind: "user" } | { kind: "team"; teamId: string };

/**
 * Creates the collection on the server. The collection.updated frame brings
 * it into the config; the local id is known up front so the pane can switch
 * to it as soon as that lands.
 */
async function createTeamCollectionAndWait(
  teamId: string,
  kind: "watchlist" | "portfolio",
  name: string,
  currency?: string,
): Promise<string> {
  const created = await apiClient.createTeamCollection(teamId, {
    kind,
    name: name.trim(),
    ...(kind === "portfolio" ? { currency: (currency || "USD").toUpperCase() } : {}),
  });
  return teamCollectionLocalId(teamId, created.id);
}
