import { collectionAddTitle, collectionSymbol, removalSymbol } from "../workflow/collection-symbol";
import { isListingName, listingSnapshot, namedListings, verifiedAddWithChoice } from "../../../cli/named-listings";
import { namesCounter } from "../../../tickers/search/listing-names";
import { equityListingKey } from "../../../tickers/search/mainland-names";
import { matchesCounter, resolveCounterAdd } from "../../../cli/counter-add";
import { getLanguage, t, tf } from "../../../i18n";
import { zhOnlyTemplate, zhOnlyText } from "../../../i18n/scoped-display";
import { collectionDisplayName } from "../../../i18n/workspace-names";
import type { AppState } from "../../../state/app/context";
import type { TickerRecord } from "../../../types/ticker";
import { listingEditConflict } from "../../../data/ticker-writes";
import {
  addTickerToPortfolio,
  isManualPortfolio,
  removeTickerFromPortfolio,
} from "../../../portfolio/mutations";
import {
  applyCollectionMembershipChange,
  getCollectionTargetOptions,
  resolvePreferredCollectionTarget,
  resolveSoleCollectionTarget,
  resolveTickerInput,
} from "../workflow/ops";
import {
  getCollectionCommandAction,
  getCollectionCommandKind,
  type CollectionCommandId,
} from "../helpers";
import type { CommandBarRoute } from "../workflow/types";
import { AmbiguousCollectionTickerError, resolveCollectionTicker, resolveVerifiedTicker } from "../workflow/collection-ticker";
import { describeFormerIssuer, describeTickerChange, startTickerChangeLookup, tickerChangeLine } from "../../../tickers/ticker-changes";
import { addPastedListToWatchlist, pastedSymbolList, refuseTypedChoice } from "./collection-list";
import { runFormulaCommand } from "./formula";
import { offerPortfolioPosition } from "../../form-modal/position-offer";
import { tickerListing, tickerListingKey } from "../../../tickers/listing-identity";
import { listingCreation, listingEdit, sameListingIdentity, samePortfolioHolding } from "../../../tickers/collection-ownership";
import { matchesListingChoice, retainListingIsin, type QuickAddListing } from "../../../tickers/collection-listings";

type WorkflowDeps = Parameters<typeof resolveTickerInput>[3];

// Routes are mutable. Only the command that opened a picker knows whether
// its verified saved row had already reached the terminal at that point.
const portfolioOpenings = new WeakMap<object, {
  ticker: TickerRecord;
  openedListing: QuickAddListing;
  liveAtOpen?: TickerRecord;
}>();

export async function executeCollectionCommandAction(options: {
  commandId: CollectionCommandId;
  rawInput?: string;
  explicitTargetId?: string | null;
  selectedTicker?: TickerRecord;
  listingKey?: string;
  /** A Chinese command-bar request already chose this verified listing; skip name lookup, keep the checks. */
  resolvedListing?: QuickAddListing;
  isCurrent?: () => boolean;
  activeTickerSymbol: string | null;
  activeCollectionId: string | null;
  getState: () => AppState;
  buildWorkflowDeps: () => WorkflowDeps;
  openModeRoute: (screen: "ticker-search", initialQuery?: string, payload?: Record<string, unknown>) => void;
  openAddToPortfolioWorkflow: (
    ticker: TickerRecord,
    preferredPortfolioId?: string | null,
    openedListing?: QuickAddListing,
  ) => void;
  /** The portfolio picker's opening snapshot, preserved until the form opens. */
  positionOrigin?: object;
  /** Join the named collection without the position form. */
  directMembership?: boolean;
  pushRoute: (route: CommandBarRoute) => void;
  notify: (body: string, options?: { type?: "info" | "success" | "error"; duration?: number }) => void;
  closeAll: (options?: { revertThemePreview?: boolean }) => void;
}): Promise<void> {
  const kind = getCollectionCommandKind(options.commandId);
  const action = getCollectionCommandAction(options.commandId);
  const deps = options.buildWorkflowDeps();
  if (options.positionOrigin) {
    const opening = portfolioOpenings.get(options.positionOrigin);
    const id = options.explicitTargetId;
    if (!opening || !id || options.commandId !== "add-portfolio") {
      options.notify(listingEditConflict(options.resolvedListing?.key ?? "").message, { type: "error" });
      return;
    }
    const { ticker, openedListing, liveAtOpen } = opening;
    const symbol = ticker.metadata.ticker;
    try {
      const rows = await listingSnapshot(deps.tickerRepository, symbol, openedListing.key);
      if (options.isCurrent && !options.isCurrent()) return;
      const live = options.getState().tickers.get(symbol);
      const saved = rows.get(symbol);
      const matches = (row: TickerRecord) => sameListingIdentity(ticker, row) && matchesListingChoice(row, openedListing);
      if (!options.getState().config.portfolios.some(p => p.id === id && isManualPortfolio(p))
        || (liveAtOpen && (!live || !samePortfolioHolding(liveAtOpen, live, id)))
        || (live && !matches(live))
        || (openedListing.savedSymbol ? !saved || !matches(saved) || !samePortfolioHolding(ticker, saved, id)
          : saved || live)) {
        throw listingEditConflict(symbol);
      }
    } catch {
      if (!options.isCurrent || options.isCurrent()) options.notify(listingEditConflict(symbol).message, { type: "error" });
      return;
    }
    options.openAddToPortfolioWorkflow(ticker, id, openedListing);
    return;
  }
  if (options.rawInput && !options.selectedTicker && !options.resolvedListing && !options.listingKey && await runFormulaCommand({
    commandId: options.commandId,
    text: options.rawInput,
    explicitTargetId: options.explicitTargetId,
    activeCollectionId: options.activeCollectionId,
    deps,
    pushRoute: options.pushRoute,
    notify: options.notify,
    closeAll: options.closeAll,
  })) return;
  // Capture before the first lookup. A picker returning without a target
  // must not adopt a collection that became active while it was open.
  const listingTarget = options.explicitTargetId ?? (action === "add" && !options.listingKey
    ? resolvePreferredCollectionTarget(options.getState(), kind, options.activeCollectionId, action, null)
    : null);
  // AW takes a pasted list: every symbol that resolves joins the watchlist, and the others are named.
  const list = options.commandId === "add-watchlist" && !options.selectedTicker && !options.resolvedListing
    ? pastedSymbolList(options.rawInput)
    : null;
  const addList = (found: NonNullable<typeof list>) => addPastedListToWatchlist({
    commandId: options.commandId,
    rawInput: options.rawInput ?? "",
    list: found,
    explicitTargetId: options.explicitTargetId,
    activeCollectionId: options.activeCollectionId,
    getState: options.getState,
    buildWorkflowDeps: options.buildWorkflowDeps,
    pushRoute: options.pushRoute,
    notify: options.notify,
    closeAll: options.closeAll,
  });
  if (list && (list.separated || (await Promise.all(list.symbols.map(namesCounter))).some(Boolean)) && await addList(list)) return;
  const raw = options.rawInput?.trim();
  const counter = action === "add" && raw && !options.resolvedListing && await namesCounter(raw)
    ? await resolveCounterAdd(raw, deps.tickerRepository, deps.dataProvider)
    : null;
  if (counter?.error) {
    options.notify(t("Could not verify listing") + " · " + raw, { type: "error" });
    return;
  }
  // A row that disappears during verification is not a storage-only opening.
  const liveBeforeLookup = options.resolvedListing || (raw && isListingName(raw))
    ? new Set(options.getState().tickers.keys()) : undefined;
  let verifiedListing: Awaited<ReturnType<typeof verifiedAddWithChoice>> | undefined;
  let listingKey = options.listingKey ?? options.resolvedListing?.key;
  if (action === "add" && options.resolvedListing && !counter && !options.selectedTicker && !list?.separated) {
    try {
      if (options.isCurrent && !options.isCurrent()) return;
      const choice = options.resolvedListing;
      if (choice.disabled) throw new Error("Unavailable listing");
      verifiedListing = await verifiedAddWithChoice(choice, deps.tickerRepository, deps.dataProvider, kind, listingTarget ?? "");
      if (!verifiedListing) throw new Error("Unverified listing");
    } catch {
      if (!options.isCurrent || options.isCurrent()) {
        options.notify(t("Could not verify listing") + " · " + (raw || options.resolvedListing.key), { type: "error" });
      }
      return;
    }
  } else if (action === "add" && raw && isListingName(raw) && !counter && !options.selectedTicker && !list?.separated) {
    try {
      const matches = await namedListings(raw, options.getState().tickers, deps.dataProvider);
      if (options.isCurrent && !options.isCurrent()) return;
      if (matches) {
        if (!listingKey && !matches.exact) {
          options.pushRoute({
            kind: "picker", pickerId: "collection-listing",
            title: tf("Choose listing for {symbol}", { symbol: raw }) + " (" + matches.choices.length + ")",
            query: "", selectedIdx: 0, hoveredIdx: null,
            options: matches.choices.map(({ key, name, verify, description, disabled }) => ({
              id: key, label: key, name: [name, verify?.currency, description].filter(Boolean).join(" · "), disabled,
              detail: [verify?.type, verify?.currency, description].filter(Boolean).join(" · "),
            })),
            payload: { commandId: options.commandId, input: raw, target: listingTarget },
          });
          return;
        }
        const choice = listingKey ? matches.choices.find(row => row.key === listingKey) : matches.choices[0];
        if (!choice || choice.disabled) throw new Error("Unavailable listing");
        listingKey = choice.key;
        verifiedListing = await verifiedAddWithChoice(choice, deps.tickerRepository, deps.dataProvider, kind,
          listingTarget ?? "");
        if (!verifiedListing) throw new Error("Unverified listing");
      } else if (listingKey) {
        throw new Error("Listing no longer available");
      }
    } catch {
      if (!options.isCurrent || options.isCurrent()) options.notify(t("Could not verify listing") + " · " + raw, { type: "error" });
      return;
    }
  }
  const named = verifiedListing?.ticker;
  let openedListing = verifiedListing?.choice;
  if ((named || counter) && options.isCurrent && !options.isCurrent()) return;
  if (named) {
    const symbol = named.metadata.ticker;
    const live = options.getState().tickers.has(symbol);
    if ((liveBeforeLookup?.has(symbol) && !live) || (live && !openedListing?.savedSymbol)) {
      options.notify(listingEditConflict(symbol).message, { type: "error" });
      return;
    }
  }
  const selected = named ?? counter?.ticker ?? options.selectedTicker;
  // One typed symbol is decided as a symbol of a pasted list is: a match the list would leave for a choice is not added.
  const typed = action === "add" && !selected && !list && options.rawInput?.trim()
    ? await refuseTypedChoice(options.rawInput, deps, options.notify)
    : null;
  if (typed?.refused) {
    options.closeAll({ revertThemePreview: false });
    return;
  }
  const resolvedInput = selected
    ? { symbol: selected.metadata.ticker, ticker: selected }
    : await resolveTickerInput(
      options.rawInput,
      options.activeTickerSymbol,
      options.activeCollectionId,
      deps,
    );

  if (!resolvedInput) {
    // Spaces alone may be a company's name; addList says when it is not a list.
    if (list && !list.separated && await addList(list)) return;
    options.openModeRoute("ticker-search", options.rawInput?.trim() || "", {
      action: "collection-command",
      commandId: options.commandId,
    });
    return;
  }

  const stateForCommand = options.getState();
  let resolvedTicker = resolvedInput;
  const selectSavedOwner = (collectionId?: string | null): boolean => {
    try {
      if ((named || counter) && collectionId) {
        const { portfolios, watchlists } = options.getState().config;
        const targets = kind === "watchlist" ? watchlists : portfolios.filter(isManualPortfolio);
        if (!targets.some(entry => entry.id === collectionId)) {
          options.notify(t("Could not verify listing"), { type: "error" });
          return false;
        }
      }
      const ticker = named
        ? resolveVerifiedTicker(resolvedTicker.ticker, options.getState().tickers, kind, collectionId, openedListing?.savedSymbol)
        : resolveCollectionTicker(resolvedTicker.ticker, options.getState().tickers, kind, collectionId);
      if (named && (tickerListing(ticker).conflict || tickerListingKey(ticker) !== listingKey
        || ticker.metadata.currency !== named.metadata.currency
        || (openedListing && ticker.metadata.ticker !== named.metadata.ticker)
        || (openedListing && !matchesListingChoice(ticker, openedListing)))) {
        options.notify(t("Could not verify listing"), { type: "error" });
        return false;
      }
      if (counter) {
        const expected = equityListingKey(counter.ticker.metadata.ticker, "HKEX");
        const current = options.getState().tickers.get(ticker.metadata.ticker);
        if (!matchesCounter(ticker, expected) || (current && !matchesCounter(current, expected))) {
          options.notify(t("Could not verify listing"), { type: "error" });
          return false;
        }
      }
      if (openedListing) openedListing = retainListingIsin(openedListing, ticker);
      // Check the live owner for drift, then edit the freshly verified snapshot.
      const owner = openedListing && named ? named : ticker;
      resolvedTicker = { ...resolvedTicker, symbol: owner.metadata.ticker, ticker: owner };
      return true;
    } catch (error) {
      if (!(error instanceof AmbiguousCollectionTickerError)) throw error;
      options.notify(error.message, { type: "error" });
      return false;
    }
  };
  const requestedTarget = named || counter ? listingTarget : options.explicitTargetId;
  const active = named || counter ? null : options.activeCollectionId;
  if (!selectSavedOwner(requestedTarget ?? active)) return;
  const verifiedName = options.commandId === "add-watchlist" ? verifiedListing?.searchName : undefined;
  const displaySymbol = () => (action === "remove"
    ? removalSymbol(resolvedTicker.ticker)
    : collectionSymbol(resolvedTicker.ticker, openedListing, verifiedName)) ?? resolvedTicker.symbol;

  // A venue picked from the add row joins that collection directly. The AP
  // command still asks for the position.
  if (kind === "portfolio" && action === "add" && !options.directMembership) {
    const manualPortfolios = stateForCommand.config.portfolios.filter(isManualPortfolio);
    if (manualPortfolios.length === 0) {
      options.notify(zhOnlyText("Create a manual portfolio first."), { type: "info" });
      return;
    }

    const preferredTargetId = requestedTarget
      ?? (active && manualPortfolios.some((portfolio) => portfolio.id === active)
        ? active
        : manualPortfolios.length === 1
          ? manualPortfolios[0]!.id
          : null);

    if (!preferredTargetId) {
      const positionOrigin = openedListing ? {} : undefined;
      if (positionOrigin && openedListing) {
        portfolioOpenings.set(positionOrigin, {
          ticker: structuredClone(resolvedTicker.ticker),
          openedListing: structuredClone(openedListing),
          liveAtOpen: structuredClone(stateForCommand.tickers.get(resolvedTicker.symbol)),
        });
      }
      options.pushRoute({
        kind: "picker",
        pickerId: "collection-target",
        title: collectionAddTitle("portfolio", resolvedTicker.ticker, openedListing)
          ?? zhOnlyTemplate("Add {symbol} to Portfolio", { symbol: resolvedTicker.symbol }),
        query: "",
        selectedIdx: 0,
        hoveredIdx: null,
        options: manualPortfolios.map((portfolio) => {
          const isMember = resolvedTicker.ticker.metadata.portfolios.includes(portfolio.id);
          const label = collectionDisplayName(portfolio, stateForCommand.config);
          const description = isMember
            ? `Update position in "${label}"`
            : `Add to "${label}"`;
          return {
            id: portfolio.id,
            label,
            detail: description,
            description,
            ...(openedListing ? { freshPress: true } : {}),
          };
        }),
        payload: {
          commandId: options.commandId,
          kind,
          action,
          symbol: named ? raw ?? listingKey ?? resolvedTicker.symbol : counter?.input ?? resolvedTicker.symbol,
          listingKey,
          // The listing itself: its key typed again could read as another (AAA saved for the ASX fund is the US one).
          ticker: named ? undefined : resolvedTicker.ticker,
          ...(openedListing ? { resolvedListing: openedListing, positionOrigin } : {}),
        },
      });
      return;
    }

    if (!selectSavedOwner(preferredTargetId)) return;
    // AP submits against the saved key. Without its row the form would look the bare code up again.
    if (counter && !options.getState().tickers.has(resolvedTicker.symbol)) {
      const { ticker, symbol } = resolvedTicker;
      await deps.tickerRepository.saveTicker(ticker);
      deps.dispatch({ type: "UPDATE_TICKER", ticker });
      deps.pluginRegistry.events.emit("ticker:added", { symbol, ticker });
      if ((options.isCurrent && !options.isCurrent()) || !selectSavedOwner(preferredTargetId)) return;
    }
    if (openedListing) options.openAddToPortfolioWorkflow(resolvedTicker.ticker, preferredTargetId, openedListing);
    else options.openAddToPortfolioWorkflow(resolvedTicker.ticker, preferredTargetId);
    return;
  }

  const targetId = requestedTarget
    ?? (
      kind === "watchlist" && action === "add"
        ? resolvePreferredCollectionTarget(
          stateForCommand,
          kind,
          active,
          action,
          resolvedTicker.ticker,
        ) ?? resolveSoleCollectionTarget(
          stateForCommand,
          kind,
          action,
          resolvedTicker.ticker,
        )
        : resolvePreferredCollectionTarget(
          stateForCommand,
          kind,
          active,
          action,
          resolvedTicker.ticker,
        )
    );

  // Choosing a Chinese AW result confirms only the listing. Even a single
  // previewed watchlist needs a separate, cancellable target selection.
  const confirmWatchlist = options.commandId === "add-watchlist" && verifiedListing && !options.explicitTargetId;
  if (!targetId || confirmWatchlist) {
    const targetOptions = getCollectionTargetOptions(stateForCommand, kind, action, resolvedTicker.ticker)
      .filter(option => !targetId || option.id === targetId)
      .map((option) => ({
        id: option.id,
        label: option.label,
        detail: option.description,
        description: option.description,
        ...(confirmWatchlist ? { freshPress: true } : {}),
      }));
    if (targetOptions.length === 0) {
      options.notify(
        action === "add" && kind === "watchlist" && resolvedTicker.ticker.metadata.watchlists.length > 0
          ? tf("{symbol} is already on your watchlist.", { symbol: displaySymbol() })
          : action === "add" ? tf(kind === "watchlist" ? "No watchlists are available for {symbol}." : "No portfolios are available for {symbol}.", { symbol: resolvedTicker.symbol })
          : zhOnlyTemplate(kind === "watchlist" ? "{symbol} is not in any watchlist." : "{symbol} is not in any portfolio.", { symbol: displaySymbol() }),
        { type: "info" },
      );
      return;
    }
    options.pushRoute({
      kind: "picker",
      pickerId: "collection-target",
      title: options.commandId === "add-watchlist"
        ? collectionAddTitle("watchlist", resolvedTicker.ticker, openedListing, verifiedName)
          ?? tf("Add {symbol} to Watchlist", { symbol: resolvedTicker.symbol })
        : zhOnlyTemplate(action === "add"
          ? kind === "watchlist" ? "Add {symbol} to Watchlist" : "Add {symbol} to Portfolio"
          : kind === "watchlist" ? "Remove {symbol} from Watchlist" : "Remove {symbol} from Portfolio", {
          symbol: displaySymbol(),
        }),
      query: "",
      selectedIdx: 0,
      hoveredIdx: null,
      options: targetOptions,
      payload: {
        commandId: options.commandId,
        kind,
        action,
        symbol: named ? raw ?? listingKey ?? resolvedTicker.symbol : counter?.input ?? resolvedTicker.symbol,
        listingKey,
        ...(openedListing ? { resolvedListing: openedListing } : {}),
      },
    });
    return;
  }

  let changed = false;
  // A listing that joined a portfolio with no shares, from the add row's venue list.
  let addedToPortfolio: TickerRecord | null = null;
  if (!selectSavedOwner(targetId)) return;
  const snapshot = verifiedListing && openedListing?.savedSymbol
    ? listingEdit({ choice: openedListing, quote: verifiedListing.quote }, kind, targetId, resolvedTicker.ticker)
    : verifiedListing ? listingCreation(verifiedListing, kind, targetId) : undefined;
  if (kind === "watchlist") {
    const applied = await applyCollectionMembershipChange(
      resolvedTicker.ticker,
      kind,
      action,
      targetId,
      deps,
      snapshot,
    );
    changed = applied.changed;
    if ((counter || named) && changed && !stateForCommand.tickers.has(resolvedTicker.symbol)) {
      deps.pluginRegistry.events.emit("ticker:added", { symbol: resolvedTicker.symbol, ticker: applied.ticker });
    }
  } else {
    const portfolio = stateForCommand.config.portfolios.find((entry) => entry.id === targetId);
    if (!portfolio || !isManualPortfolio(portfolio)) {
      options.notify(zhOnlyText("Choose a manual portfolio."), { type: "error" });
      return;
    }

    const result = action === "add"
      ? addTickerToPortfolio(resolvedTicker.ticker, targetId)
      : removeTickerFromPortfolio(resolvedTicker.ticker, targetId);

    changed = result.changed;
    if (result.changed) {
      let saved = result.ticker;
      if (snapshot) saved = await deps.tickerRepository.saveTicker(result.ticker, snapshot, options.getState) ?? result.ticker;
      else await deps.tickerRepository.saveTicker(result.ticker);
      deps.dispatch({ type: "UPDATE_TICKER", ticker: saved });
      if (action === "add") addedToPortfolio = saved;
    }
  }

  const targets = kind === "watchlist" ? stateForCommand.config.watchlists : stateForCommand.config.portfolios;
  const target = targets.find((entry) => entry.id === targetId);
  const targetName = target ? collectionDisplayName(target, stateForCommand.config) : targetId;
  const collection = getLanguage() === "en" ? `"${targetName}"` : targetName;
  if (changed) {
    options.notify(
      action === "add"
        ? tf("Added {symbol} to {collection}.", { symbol: displaySymbol(), collection })
        : zhOnlyTemplate('Removed {symbol} from "{name}".', { symbol: displaySymbol(), name: targetName }),
      { type: "success" },
    );
    if (action === "add") {
      // Listed only abroad: the venue and currency it went to, as `watchlist add` says it.
      if (typed?.abroad) options.notify(typed.abroad, { type: "info" });
      notifyTickerChange(deps.dataProvider, resolvedTicker.ticker, options.notify);
    }
  } else {
    options.notify(
      action === "add"
        ? tf("{symbol} is already in {collection}.", { symbol: displaySymbol(), collection })
        : zhOnlyTemplate('{symbol} is not in "{name}".', { symbol: displaySymbol(), name: targetName }),
      { type: "info" },
    );
  }
  // Its position form is next, as after the add row's own add; Esc skips it.
  if (addedToPortfolio) offerPortfolioPosition(options.getState().config, addedToPortfolio, targetId);
  options.closeAll({ revertThemePreview: false });
}

/** How long an added symbol's change lookup may take before its toast is dropped. */
const CHANGE_TOAST_WAIT_MS = 3_000;

/**
 * The added symbol's change (FB is now META) as its own toast, as `watchlist
 * add` prints it, once the lookup answers. Nothing waits on it.
 */
function notifyTickerChange(
  dataProvider: WorkflowDeps["dataProvider"],
  ticker: TickerRecord,
  notify: (body: string, options?: { type?: "info" }) => void,
): void {
  const { ticker: symbol, exchange, name } = ticker.metadata;
  void startTickerChangeLookup(dataProvider, symbol, exchange).settle(CHANGE_TOAST_WAIT_MS).then((payload) => {
    // Else the company that merged away from it: GOGL was Golden Ocean, now CMB.Tech's CMBT.
    const line = tickerChangeLine(describeTickerChange(symbol, payload, { name })) ?? describeFormerIssuer(symbol, payload, { name })?.note;
    if (line) notify(line, { type: "info" });
  });
}
