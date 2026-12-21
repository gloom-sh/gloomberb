import { isListingName, listingSnapshot, namedListings, verifiedAddWithChoice } from "../../../cli/named-listings";
import { isCounterName, equityListingKey } from "../../../tickers/search/mainland-names";
import { matchesCounter, resolveCounterAdd } from "../../../cli/counter-add";
import { getLanguage, t, tf } from "../../../i18n";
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
  getCollectionCommandVerb,
  type CollectionCommandId,
} from "../helpers";
import type { CommandBarRoute } from "../workflow/types";
import { AmbiguousCollectionTickerError, normalizedResearchAlias, resolveCollectionTicker, tickerListing, tickerListingKey } from "../workflow/collection-ticker";
import { describeFormerIssuer, describeTickerChange, startTickerChangeLookup, tickerChangeLine } from "../../../tickers/ticker-changes";
import { addPastedListToWatchlist, pastedSymbolList, refuseTypedChoice } from "./collection-list";
import { offerPortfolioPosition } from "../../form-modal/position-offer";
import { savedPositionListing } from "../../../tickers/listing-identity";
import { listingCreation, listingEdit, sameListingIdentity, samePositionTarget } from "../../../tickers/collection-ownership";
import { matchesListingChoice, retainListingIsin, type QuickAddListing } from "../../../tickers/collection-listings";
import {
  createPositionFormOrigin,
  type PositionFormOrigin,
  type PortfolioFormTicker,
  type PositionSource,
} from "../workflow/portfolio-position";

type WorkflowDeps = Parameters<typeof resolveTickerInput>[3];

// Routes are mutable. Only the command that opened a picker knows whether
// its verified saved row had already reached the terminal at that point.
const portfolioOpenings = new WeakMap<PositionFormOrigin, {
  origin: PositionFormOrigin;
  storageOnly: boolean;
}>();

export async function executeCollectionCommandAction(options: {
  commandId: CollectionCommandId;
  rawInput?: string;
  explicitTargetId?: string | null;
  selectedTicker?: PortfolioFormTicker;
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
    ticker: PortfolioFormTicker,
    preferredPortfolioId?: string | null,
    openedListing?: QuickAddListing,
    positionSource?: PositionSource,
  ) => void;
  /** The portfolio picker's opening snapshot, preserved until the form opens. */
  positionOrigin?: PositionFormOrigin;
  /** Join the named collection without the position form. */
  directMembership?: boolean;
  pushRoute: (route: CommandBarRoute) => void;
  notify: (body: string, options?: { type?: "info" | "success" | "error"; duration?: number }) => void;
  closeAll: (options?: { revertThemePreview?: boolean }) => void;
}): Promise<void> {
  const kind = getCollectionCommandKind(options.commandId);
  const action = getCollectionCommandAction(options.commandId);
  const deps = options.buildWorkflowDeps();
  const positionForm = options.commandId === "add-portfolio" && !options.directMembership;
  const explicitPortfolioId = options.explicitTargetId?.trim();
  const validPortfolio = () => {
    if (!explicitPortfolioId || options.getState().config.portfolios.some(
      (portfolio) => portfolio.id === explicitPortfolioId && isManualPortfolio(portfolio),
    )) return true;
    options.notify(t("Choose a manual portfolio."), { type: "error" });
    return false;
  };
  if (positionForm && !validPortfolio()) return;
  // The portfolio picker already verified this listing. Carry its opening
  // snapshot and source straight into the form so saving checks that saved
  // row and the chosen portfolio, without re-resolving or choosing a fallback.
  if (options.positionOrigin) {
    if (!positionForm || !explicitPortfolioId) {
      options.notify(t("Choose a manual portfolio."), { type: "error" });
      return;
    }
    const opening = portfolioOpenings.get(options.positionOrigin);
    if (!opening) {
      options.notify(listingEditConflict(options.positionOrigin.ticker.metadata.ticker).message, { type: "error" });
      return;
    }
    const { ticker, source, openedListing } = opening.origin;
    if (source === "saved") {
      let rows: Map<string, TickerRecord>;
      try {
        rows = await listingSnapshot(deps.tickerRepository);
      } catch {
        if (options.isCurrent && !options.isCurrent()) return;
        options.notify(t("Could not verify listing"), { type: "error" });
        return;
      }
      if (options.isCurrent && !options.isCurrent()) return;
      const saved = rows.get(ticker.metadata.ticker);
      const live = options.getState().tickers.get(ticker.metadata.ticker);
      // A verified row may not have reached the terminal yet. Its exact
      // storage key is still required, and any live copy must agree.
      if (!saved || (!live && !opening.storageOnly)) {
        options.notify(listingEditConflict(ticker.metadata.ticker).message, { type: "error" });
        return;
      }
      const matches = (row: TickerRecord) => openedListing
        ? sameListingIdentity(ticker, row) && matchesListingChoice(row, openedListing)
        : samePositionTarget(ticker, row, explicitPortfolioId) && !savedPositionListing(row)?.conflict;
      if (!matches(saved) || (live && !matches(live))) {
        options.notify(t("Could not verify listing"), { type: "error" });
        return;
      }
    }
    if (options.isCurrent && !options.isCurrent()) return;
    if (!validPortfolio()) return;
    options.openAddToPortfolioWorkflow(ticker, explicitPortfolioId, openedListing, source);
    return;
  }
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
  if (list && (list.separated || list.symbols.some(isCounterName)) && await addList(list)) return;
  const raw = options.rawInput?.trim();
  const counter = action === "add" && raw && !options.resolvedListing && isCounterName(raw)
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
  // The ambiguity check can outlive a local holding. Do not let a
  // disappearance turn a saved edit into a provider upsert or staged add.
  const stored = !selected && raw && positionForm
    ? options.getState().tickers.get(raw.toUpperCase()) : undefined;
  // One typed symbol is decided as a symbol of a pasted list is: a match the list would leave for a choice is not added.
  const typed = action === "add" && !selected && !list && options.rawInput?.trim()
    ? await refuseTypedChoice(options.rawInput, deps, options.notify)
    : null;
  if (typed?.refused) {
    options.closeAll({ revertThemePreview: false });
    return;
  }
  if (positionForm && !validPortfolio()) return;
  if (stored && !options.getState().tickers.has(stored.metadata.ticker)) {
    options.notify(listingEditConflict(stored.metadata.ticker).message, { type: "error" });
    return;
  }
  const normalized = stored && normalizedResearchAlias(stored, options.getState().tickers);
  const input = selected ?? normalized;
  const resolvedInput = input
    ? { symbol: input.metadata.ticker, ticker: input }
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

  let resolvedTicker = resolvedInput;
  // Verified choices already carry the row and saved key from the same snapshot.
  if (action === "add" && !verifiedListing && !options.getState().tickers.has(resolvedInput.symbol)) {
    try {
      const durable = (await listingSnapshot(deps.tickerRepository)).get(resolvedInput.symbol);
      if (durable) resolvedTicker = { ...resolvedInput, ticker: durable };
    } catch {
      if (!options.isCurrent || options.isCurrent()) options.notify(t("Could not verify listing"), { type: "error" });
      return;
    }
    if (options.isCurrent && !options.isCurrent()) return;
  }
  const stateForCommand = options.getState();
  if (positionForm && "source" in resolvedInput && resolvedInput.source === "local"
    && !stateForCommand.tickers.has(resolvedInput.symbol)) {
    options.notify(listingEditConflict(resolvedInput.symbol).message, { type: "error" });
    return;
  }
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
      const ticker = resolveCollectionTicker(
        resolvedTicker.ticker, options.getState().tickers, kind, collectionId, openedListing?.savedSymbol,
      );
      // Ordinary AP edits a stored instrument, including contracts whose
      // underlying trades on a different venue. Keep listing verification
      // for new rows, Chinese listings and direct collection commands.
      const conflicts = (row: TickerRecord) =>
        positionForm && !named && !counter && stateForCommand.tickers.has(row.metadata.ticker)
          ? savedPositionListing(row)?.conflict
          : tickerListing(row).conflict;
      if (conflicts(resolvedTicker.ticker) || conflicts(ticker)) {
        options.notify(t("Could not verify listing"), { type: "error" });
        return false;
      }
      if (named && (tickerListingKey(ticker) !== listingKey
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

  // A venue picked from the add row joins that collection directly. The AP
  // command still asks for the position.
  if (positionForm) {
    if (!validPortfolio()) return;
    const manualPortfolios = stateForCommand.config.portfolios.filter(isManualPortfolio);
    if (manualPortfolios.length === 0) {
      options.notify("Create a manual portfolio first.", { type: "info" });
      return;
    }

    const preferredTargetId = requestedTarget
      ?? (active && manualPortfolios.some((portfolio) => portfolio.id === active)
        ? active
        : manualPortfolios.length === 1
          ? manualPortfolios[0]!.id
          : null);

    // Ordinary AP can synthesize a collection key from a saved research alias.
    // Keep the source through target selection and on the form, never on disk.
    const source = normalized ? stored : stateForCommand.tickers.get(resolvedInput.symbol);
    const researchAlias = options.selectedTicker?.researchAlias ?? (
      !named && !counter && !stateForCommand.tickers.has(resolvedTicker.symbol) ? source?.metadata.ticker : undefined
    );
    const formTicker = () => researchAlias ? { ...resolvedTicker.ticker, researchAlias } : resolvedTicker.ticker;
    const formOrigin = (inState: boolean) => createPositionFormOrigin(formTicker(), inState, openedListing);
    if (!preferredTargetId) {
      const inState = options.getState().tickers.has(resolvedTicker.symbol);
      const positionOrigin = formOrigin(inState);
      portfolioOpenings.set(positionOrigin, {
        origin: structuredClone(positionOrigin),
        storageOnly: !inState && positionOrigin.source === "saved",
      });
      options.pushRoute({
        kind: "picker",
        pickerId: "collection-target",
        title: `Add ${resolvedTicker.symbol} to Portfolio`,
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
          };
        }),
        payload: {
          commandId: options.commandId,
          kind,
          action,
          symbol: named ? raw ?? listingKey ?? resolvedTicker.symbol : counter?.input ?? resolvedTicker.symbol,
          listingKey,
          // The listing itself: its key typed again could read as another (AAA saved for the ASX fund is the US one).
          ticker: named ? undefined : positionOrigin.ticker,
          ...(openedListing ? { resolvedListing: openedListing } : {}),
          positionOrigin,
        },
      });
      return;
    }

    if (!selectSavedOwner(preferredTargetId)) return;
    // AP submits against the saved key. Without its row the form would look the bare code up again.
    if ((counter || named) && !options.resolvedListing && !openedListing?.savedSymbol
      && !options.getState().tickers.has(resolvedTicker.symbol)) {
      const { ticker, symbol } = resolvedTicker;
      const creation = verifiedListing && !verifiedListing.choice.savedSymbol
        ? listingCreation(verifiedListing, kind, preferredTargetId) : undefined;
      await deps.tickerRepository.saveTicker(ticker, creation);
      deps.dispatch({ type: "UPDATE_TICKER", ticker });
      deps.pluginRegistry.events.emit("ticker:added", { symbol, ticker });
      if ((options.isCurrent && !options.isCurrent()) || !selectSavedOwner(preferredTargetId)) return;
    }
    const origin = formOrigin(options.getState().tickers.has(resolvedTicker.symbol));
    options.openAddToPortfolioWorkflow(origin.ticker, preferredTargetId, origin.openedListing, origin.source);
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
  const confirmWatchlist = options.commandId === "add-watchlist" && options.resolvedListing && !options.explicitTargetId;
  if (!targetId || confirmWatchlist) {
    const targetOptions = getCollectionTargetOptions(stateForCommand, kind, action, resolvedTicker.ticker)
      .filter(option => !targetId || option.id === targetId)
      .map((option) => ({
        id: option.id,
        label: option.label,
        detail: option.description,
        description: option.description,
      }));
    if (targetOptions.length === 0) {
      options.notify(
        action === "add" && kind === "watchlist" && resolvedTicker.ticker.metadata.watchlists.length > 0
          ? tf("{symbol} is already on your watchlist.", { symbol: resolvedTicker.symbol })
          : action === "add" ? tf(kind === "watchlist" ? "No watchlists are available for {symbol}." : "No portfolios are available for {symbol}.", { symbol: resolvedTicker.symbol })
          : `${resolvedTicker.symbol} is not in any ${kind}.`,
        { type: "info" },
      );
      return;
    }
    options.pushRoute({
      kind: "picker",
      pickerId: "collection-target",
      title: options.commandId === "add-watchlist"
        ? tf("Add {symbol} to Watchlist", { symbol: resolvedTicker.symbol })
        : `${getCollectionCommandVerb(action)} ${resolvedTicker.symbol} ${action === "add" ? "to" : "from"} ${kind === "watchlist" ? "Watchlist" : "Portfolio"}`,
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
      options.notify("Choose a manual portfolio.", { type: "error" });
      return;
    }

    const result = action === "add"
      ? addTickerToPortfolio(resolvedTicker.ticker, targetId)
      : removeTickerFromPortfolio(resolvedTicker.ticker, targetId);

    changed = result.changed;
    if (result.changed) {
      const saved = await deps.tickerRepository.saveTicker(result.ticker, snapshot) ?? result.ticker;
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
        ? tf("Added {symbol} to {collection}.", { symbol: resolvedTicker.symbol, collection })
        : `Removed ${resolvedTicker.symbol} from "${targetName}".`,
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
        ? tf("{symbol} is already in {collection}.", { symbol: resolvedTicker.symbol, collection })
        : `${resolvedTicker.symbol} is not in "${targetName}".`,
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
