import { useCallback, useEffect, useRef, useState } from "react";
import { Box, Text, useUiCapabilities, type InputRenderable } from "../../../../../ui";
import { usePaneFooter } from "../../../../../components";
import { Button, choiceDialog, DialogFrame, InlineQuickAddRow } from "../../../../../components/ui";
import { useShortcut } from "../../../../../react/input";
import { isPlainKey } from "../../../../../utils/keyboard";
import { useAppDispatch, useAppGetState, useAppSelector } from "../../../../../state/app/context";
import { useAppInputCapture } from "../../../../../state/app/input-capture";
import { translatedHintLabel } from "../../../../../components/ui/key-hint-words";
import { t, tf } from "../../../../../i18n";
import { getSharedRegistry } from "../../../../registry";
import { usePluginAppActions } from "../../../../runtime";
import { isDialogOpen } from "../../../../../ui/dialog-stack";
import { fitDialogWidth } from "../../../../../components/ui/frame";
import { DialogActions } from "../../../../../components/ui/dialog-actions";
import { useDialog, type DialogApi } from "../../../../../ui/dialog";
import { colors, priceColor } from "../../../../../theme/colors";
import { MISSING_VALUE, formatPercentRaw } from "../../../../../utils/format";
import { formatMarketPrice, quoteFormatOptions } from "../../../../../market-data/market/format";
import { localNameQuery, type QuickAddListing } from "../../../../../tickers/collection-listings";
import { listingChoiceQuery, upsertTickerFromSearchResult } from "../../../../../tickers/search";
import type { TickerRecord, WatchlistFormula } from "../../../../../types/ticker";
import { addTickerToPortfolio, addTickerToWatchlist, isManualPortfolio } from "../../../../../portfolio/mutations";
import { formulaName } from "../../../../../portfolio/formula-rows/add";
import { formulaChangeText, formulaValueText } from "../../../../../portfolio/formula-rows/cells";
import { formulaRowKey } from "../../../../../portfolio/formula-rows/row";
import { readFormula } from "../../../../../portfolio/formula-rows/spec";
import { addWatchlistFormulas } from "../../../../../portfolio/watchlist-formulas";
import { applyConfig } from "../../../../../state/app/apply-config";
import { foldTypedText } from "../../../../../utils/typed-text";
import { offerPortfolioPosition } from "../../../../../components/form-modal/position-offer";
import { displayTickerKey } from "../../../../../utils/exchanges";
import { tickerChangeLine } from "../../../../../tickers/ticker-changes";
import { logFailure } from "../../../../../utils/log-failure";
import { addSymbolList, describeListAdd, refuseTypedChoice, withSavedTickers } from "../../../../../components/command-bar/commands/collection-list";
import type { SymbolRow } from "../../../../../cli/symbol-rows";
import { symbolInputKey } from "../../../../../cli/symbol-args";
import { listAddLookups } from "../../../../../tickers/batched-lookups";
import type { DataProvider } from "../../../../../types/data-provider";
import {
  checkQuickAddFormula,
  checkQuickAddList,
  IDLE_VALIDATION,
  isPlausibleListingQuery,
  exchangeLabelFromValidation,
  mayBeQuickAddList,
  isSpacedListingName,
  normalizeQuickAddQuery,
  QUICK_ADD_REFUSAL,
  resolveQuickAddValidation,
  tickerNameFromValidation,
  type QuickAddCollectionKind,
  type QuickAddValidation,
} from "./resolution";

/** A ratio or a spread (RSP/SPY), whose listings are looked up one by one. */
const typedAsFormula = (value: string) => readFormula(foldTypedText(value)) != null;

function needsListingPicker(query: string): boolean {
  return !typedAsFormula(query) && !!listingChoiceQuery(query) && !localNameQuery(query)?.exchange;
}

const QUICK_ADD_DEBOUNCE_MS = 300;
/** The pane key that opens the add row, as its footer hint shows it. */
export const QUICK_ADD_KEY = "a";

export type { QuickAddCollectionKind } from "./resolution";

function QuickAddPreview({
  validation,
  collectionKind,
  submitting,
  cleared,
}: {
  validation: QuickAddValidation;
  collectionKind: QuickAddCollectionKind | "pane";
  submitting: boolean;
  /** The field was emptied after the add failed: the line names what was typed. */
  cleared: boolean;
}) {
  if (submitting) {
    return <Text fg={colors.textDim}>{t("adding...")}</Text>;
  }

  if (validation.status === "idle") {
    return <Text fg={colors.textMuted}> </Text>;
  }

  if (validation.status === "checking") {
    const progress = validation.progress;
    return <Text fg={colors.textDim}>{progress
      ? tf("Checking {looked} of {total}...", { looked: progress.looked, total: progress.total })
      : tf("{query} checking...", { query: validation.query })}</Text>;
  }

  if (validation.status === "missing" || validation.status === "error") {
    const message = t(validation.message);
    return <Text fg={colors.textMuted}>{cleared && validation.message !== QUICK_ADD_REFUSAL ? `${validation.query}  ${message}` : message}</Text>;
  }

  if (validation.status === "choose") {
    const only = validation.listings?.length === 1 ? validation.listings[0] : null;
    if (only) return <Text fg={colors.textMuted}>{only.name} {displayTickerKey(only.key)}</Text>;
    return <Text fg={colors.textMuted}>{t("Multiple listings")}</Text>;
  }

  if (validation.status === "list") {
    if (collectionKind === "pane") return null;
    // What Enter adds, then what it leaves out, in the order they were pasted.
    const { ready, left } = splitListRows(validation.rows);
    return (
      <Box flexDirection="row" overflow="hidden">
        <Text fg={ready.length > 0 ? colors.textDim : colors.textMuted} flexShrink={0}>
          {ready.length === 0
            ? t("Nothing to add")
            // "of 3" says some are left out even where a narrow row cuts the reasons after it.
            : left.length > 0
              ? tf("Add {count} of {total}: {symbols}", { count: ready.length, total: validation.rows.length, symbols: joinSymbols(ready.map(rowSymbol)) })
              : tf("Add {count}: {symbols}", { count: ready.length, symbols: joinSymbols(ready.map(rowSymbol)) })}
        </Text>
        {left.length > 0 ? <Text fg={colors.warning}>{`  ${listLeftOutText(left, collectionKind)}`}</Text> : null}
      </Box>
    );
  }

  if (validation.status === "duplicate" || (validation.status === "formula" && validation.listed)) {
    return <Text fg={colors.textMuted}>{tf("{symbol} already in {collection}", {
      symbol: validation.status === "formula" ? validation.found.formula.expression : validation.symbol,
      collection: t(collectionKind === "portfolio" ? "Portfolio" : "Watchlist"),
    })}</Text>;
  }

  if (validation.status === "formula") {
    const { formula, value } = validation.found;
    return (
      <Box flexDirection="row" overflow="hidden">
        <Text fg={colors.textDim} flexShrink={0}>{`${formula.expression === validation.query ? "" : `${formula.expression} `}${formulaValueText(value)} `}</Text>
        <Text fg={value.change == null ? colors.textDim : priceColor(value.change)} flexShrink={0}>
          {value.changePercent == null ? formulaChangeText(value) : formatPercentRaw(value.changePercent)}
        </Text>
        <Text fg={colors.textMuted}>{`  ${t(formulaName(formula))}`}</Text>
      </Box>
    );
  }

  const quote = validation.quote;
  const assetCategory = validation.ticker?.metadata.assetCategory
    ?? (validation.resolved.kind === "provider" ? validation.resolved.result.type : undefined);
  const priceText = quote?.price != null
    ? formatMarketPrice(quote.price, { ...quoteFormatOptions(quote, assetCategory), maxWidth: 12 })
    : MISSING_VALUE;
  const changeValue = quote?.changePercent;
  const name = tickerNameFromValidation(validation);
  const exchange = exchangeLabelFromValidation(validation);
  const showSymbol = normalizeQuickAddQuery(validation.symbol) !== validation.query;
  const symbolPrefix = showSymbol ? `${validation.symbol} ` : "";
  // A symbol whose company moved on says where it went before it is added, ahead of the
  // name of what lists there now; the add notice prints the whole line.
  const change = validation.change?.kind === "moved" ? validation.change : null;
  const moved = change?.listed ? `${change.issuer ?? `the former ${change.symbol}`} trades as ${change.tradesAs}` : change?.note;

  return (
    <Box flexDirection="row" overflow="hidden">
      <Text fg={colors.textDim} flexShrink={0}>{`${symbolPrefix}${priceText} `}</Text>
      <Text fg={changeValue == null ? colors.textDim : priceColor(changeValue)} flexShrink={0}>
        {formatPercentRaw(changeValue)}
      </Text>
      {moved ? <Text fg={colors.warning} flexShrink={0}>{`  ${moved}`}</Text> : null}
      {name && (!change || change.listed) ? <Text fg={colors.textMuted}>{`  ${name}`}</Text> : null}
      {exchange && !change ? <Text fg={colors.textDim}>{`  ${exchange}`}</Text> : null}
    </Box>
  );
}

/** A list's rows Enter adds, and the others. */
function splitListRows(rows: readonly SymbolRow[]): { ready: SymbolRow[]; left: SymbolRow[] } {
  return {
    ready: rows.filter((row) => row.status === "added"),
    left: rows.filter((row) => row.status !== "added"),
  };
}

/** The symbol a row adds, as the list shows it: its listing's symbol, else the entry as typed. */
function rowSymbol(row: SymbolRow): string {
  return row.symbol ?? symbolInputKey(row.input);
}

/** Symbols on one line, with commas where one of them has spaces of its own (`CL=F - BZ=F`). */
const joinSymbols = (symbols: readonly string[]) => symbols.join(symbols.some((symbol) => symbol.includes(" ")) ? ", " : " ");

/**
 * What a list leaves out and why, as `watchlist add` names them: `needs a choice: DISH PSKY · not found: ROG.SW ·
 * already in Watchlist: AAPL · not added: GPS · not a symbol: N/A --`.
 */
function listLeftOutText(left: readonly SymbolRow[], collectionKind: QuickAddCollectionKind): string {
  const named = (statuses: SymbolRow["status"][]) => left.filter((row) => statuses.includes(row.status))
    .map((row) => row.status === "already_listed" ? rowSymbol(row) : row.status === "not_a_symbol" ? row.input.trim() : symbolInputKey(row.input));
  const parts: [string, string[]][] = [
    [t("needs a choice"), named(["needs_choice"])],
    [t("not found"), named(["not_found"])],
    [tf("already in {collection}", { collection: t(collectionKind === "portfolio" ? "Portfolio" : "Watchlist") }), named(["already_listed"])],
    [t("not added"), named(["failed"])],
    [t("not looked up"), named(["not_looked_up"])],
    [t("not a symbol"), named(["not_a_symbol"])],
  ];
  return parts.filter(([, symbols]) => symbols.length > 0).map(([label, symbols]) => `${label}: ${joinSymbols(symbols)}`).join(" · ");
}

interface CollectionQuickAddProps {
  collectionId: string;
  collectionKind: QuickAddCollectionKind;
  collectionName: string;
  focused: boolean;
  width: number;
  onAdded: (symbol: string) => void;
  onFocusChange?: (focused: boolean) => void;
}

type Notify = ReturnType<typeof usePluginAppActions>["notify"];

export function QuickAddTickerInput(props: CollectionQuickAddProps) {
  const { notify } = usePluginAppActions();
  return <QuickAddField {...props} notify={notify} />;
}

/** The watchlist picker for one listing, without creating a holding or writing to a collection. */
export function pickPaneTicker(dialog: DialogApi, notify: Notify) {
  return dialog.prompt<string>({
    content: ({ resolve, dismiss }) => (
      <QuickAddField collectionKind="pane" focused width={52} notify={notify} onAdded={resolve} onCancel={dismiss} />
    ),
  });
}

function QuickAddField(props: (CollectionQuickAddProps | {
  collectionKind: "pane";
  collectionId?: never;
  collectionName?: never;
  focused: boolean;
  width: number;
  onAdded: (symbol: string) => void;
  onFocusChange?: never;
  onCancel: () => void;
}) & { notify: Notify }) {
  const { collectionId, collectionKind, collectionName, focused, width, onAdded, onFocusChange, notify } = props;
  const picking = collectionKind === "pane";
  const { nativePaneChrome } = useUiCapabilities();
  const dispatch = useAppDispatch();
  const getState = useAppGetState();
  const tickers = useAppSelector((state) => state.tickers);
  const financials = useAppSelector((state) => state.financials);
  const inputRef = useRef<InputRenderable | null>(null);
  const validationSeqRef = useRef(0);
  const [inputFocused, setInputFocused] = useState(picking);
  const [inputValue, setInputValue] = useState("");
  const [validation, setValidation] = useState<QuickAddValidation>(IDLE_VALIDATION);
  const [submitting, setSubmitting] = useState(false);
  useAppInputCapture(!picking && inputFocused && focused);

  const focusInput = useCallback(() => {
    if (!focused) return;
    setInputFocused(true);
    queueMicrotask(() => inputRef.current?.focus?.());
  }, [focused]);

  const blurInput = useCallback(() => {
    setInputFocused(false);
  }, []);

  // A symbol with no listing leaves the field, so the next one typed replaces
  // it instead of running on (OMV.VIREP.MC); the line under it still says what
  // failed until something is typed.
  const keepFailureRef = useRef(false);
  // What a pasted list's check read, for this collection, so the next edit and the add that Enter makes ask only
  // what is new; a cleared row starts anew.
  const lookupsRef = useRef<Promise<DataProvider> | null>(null);
  const listLookups = useCallback(() => {
    const registry = getSharedRegistry();
    if (!registry) return null;
    lookupsRef.current ??= listAddLookups(registry.marketData);
    return lookupsRef.current;
  }, []);
  useEffect(() => { lookupsRef.current = null; }, [collectionId, collectionKind]);
  const resetInput = useCallback(() => {
    keepFailureRef.current = false;
    lookupsRef.current = null;
    setInputValue("");
    // The field keeps its own text, cursor and scroll until told: an add that left them read the next symbol
    // scrolled by one ("+ SDTRY=X" for USDTRY=X).
    inputRef.current?.editBuffer?.setText?.("");
    inputRef.current?.setCursorOffset?.(0);
    setValidation(IDLE_VALIDATION);
  }, []);

  /** An add is done: the row closes, empty, and `a` opens it again. */
  const closeAfterAdd = useCallback(() => {
    // Blurred first: a browser's field reports its text as it loses focus, which would undo the clearing.
    inputRef.current?.blur?.();
    resetInput();
    setInputFocused(false);
  }, [resetInput]);

  const clearFailedInput = useCallback((failure: QuickAddValidation) => {
    keepFailureRef.current = true;
    validationSeqRef.current += 1;
    setInputValue("");
    // The focused field keeps its own text and cursor until told, as the chart composer's add field is.
    inputRef.current?.editBuffer?.setText?.("");
    inputRef.current?.setCursorOffset?.(0);
    setValidation(failure);
  }, []);

  // `NET:` is the command bar's venue dropdown. Choosing a row adds it here.
  const handOffListingChoice = useCallback((query: string) => {
    validationSeqRef.current += 1;
    if (collectionKind !== "pane" && !isDialogOpen()) {
      dispatch({
        type: "SET_COMMAND_BAR",
        open: true,
        query,
        launch: { kind: "add-listing", collectionId, collectionKind },
      });
    }
    resetInput();
    blurInput();
  }, [blurInput, collectionId, collectionKind, dispatch, resetInput]);

  useEffect(() => {
    onFocusChange?.(inputFocused && focused);
  }, [focused, inputFocused, onFocusChange]);

  useEffect(() => {
    if (!focused && inputFocused) {
      blurInput();
    }
  }, [blurInput, focused, inputFocused]);

  // Read when a lookup runs, so a quote tick does not look the typed symbol up again.
  const tickersRef = useRef(tickers);
  tickersRef.current = tickers;
  const financialsRef = useRef(financials);
  financialsRef.current = financials;
  const validateQuery = useCallback((query: string, selected?: QuickAddListing): Promise<QuickAddValidation> => {
    return resolveQuickAddValidation({
      query, selected,
      ...(picking ? { collectionKind } : { collectionKind, collectionId }),
      tickers: tickersRef.current,
      financials: financialsRef.current,
    });
  }, [collectionId, collectionKind]);
  const checkFormula = useCallback(async (text: string): Promise<QuickAddValidation | null> => {
    const registry = getSharedRegistry();
    if (!registry || collectionKind === "pane" || !typedAsFormula(text)) return null;
    return checkQuickAddFormula({
      text, collection: { kind: collectionKind, id: collectionId }, config: getState().config, store: registry.tickerRepository, dataProvider: registry.marketData,
    });
  }, [collectionId, collectionKind, getState]);
  // Words or a pasted list are read and decided as `watchlist add` reads and decides them, in the case typed, every
  // entry of it; one symbol among them is checked as one typed alone.
  const validateInput = useCallback(async (
    value: string,
    onProgress?: (looked: number, total: number) => void,
  ): Promise<QuickAddValidation> => {
    const query = normalizeQuickAddQuery(value);
    try {
      const formula = await checkFormula(value);
      if (formula) return formula;
      if (collectionKind === "pane" || !mayBeQuickAddList(value)) return await validateQuery(query);
      if (await isSpacedListingName(value)) return validateQuery(query);
      const registry = getSharedRegistry();
      const lookups = listLookups();
      if (!registry || !lookups) return { status: "error", query, message: "Ticker lookup unavailable" };
      const checked = await checkQuickAddList({
        value,
        collectionId,
        collectionKind,
        config: getState().config,
        dataProvider: await lookups,
        tickerRepository: registry.tickerRepository,
        getTickers: () => tickersRef.current,
        onProgress,
      });
      if ("entry" in checked) return await checkFormula(checked.entry) ?? await validateQuery(normalizeQuickAddQuery(checked.entry));
      return { status: "list", query, ...checked };
    } catch (error) {
      logFailure("portfolio-list.quick-add", "Check what was typed failed")(error);
      return { status: "error", query, message: "Ticker lookup failed" };
    }
  }, [checkFormula, collectionId, collectionKind, getState, listLookups, validateQuery]);

  useEffect(() => {
    const query = normalizeQuickAddQuery(inputValue);
    validationSeqRef.current += 1;
    const seq = validationSeqRef.current;

    if (!query) {
      if (!keepFailureRef.current) setValidation(IDLE_VALIDATION);
      return;
    }
    keepFailureRef.current = false;

    if (!picking && needsListingPicker(query)) {
      setValidation(IDLE_VALIDATION);
      const timeoutId = setTimeout(() => {
        if (validationSeqRef.current !== seq) return;
        handOffListingChoice(query);
      }, QUICK_ADD_DEBOUNCE_MS);
      return () => clearTimeout(timeoutId);
    }

    // A pasted list's separators are no symbol's: each entry is checked on its own.
    if (!mayBeQuickAddList(inputValue) && !isPlausibleListingQuery(query) && (picking || !typedAsFormula(inputValue))) {
      setValidation({ status: "missing", query, message: QUICK_ADD_REFUSAL });
      return;
    }

    setValidation({ status: "checking", query });
    const value = inputValue;
    // A long list says how far its check has got.
    const progress = (looked: number, total: number) => {
      if (validationSeqRef.current === seq && total > 1) setValidation({ status: "checking", query, progress: { looked, total } });
    };
    const timeoutId = setTimeout(() => {
      validateInput(value, progress).then((result) => {
        if (validationSeqRef.current === seq) {
          setValidation(result);
        }
      }).catch(logFailure("portfolio-list.quick-add", "Check ticker failed"));
    }, QUICK_ADD_DEBOUNCE_MS);

    return () => clearTimeout(timeoutId);
  }, [handOffListingChoice, inputValue, picking, validateInput]);

  /** Adds one checked symbol; null when the collection already had it. */
  const addReady = useCallback(async (
    ready: Extract<QuickAddValidation, { status: "ready" | "duplicate" }>,
  ): Promise<{ symbol: string; ticker: TickerRecord; note: string | null } | null> => {
    const registry = getSharedRegistry();
    if (!registry) throw new Error("Ticker lookup unavailable.");
    if (collectionKind === "pane") return null;
    let ticker: TickerRecord;
    let created = false;
    if (ready.resolved.kind === "local") {
      ticker = ready.resolved.ticker;
    } else {
      const result = await upsertTickerFromSearchResult(registry.tickerRepository, ready.resolved.result);
      ticker = result.ticker;
      created = result.created;
    }

    const result = collectionKind === "portfolio"
      ? addTickerToPortfolio(ticker, collectionId)
      : addTickerToWatchlist(ticker, collectionId);
    if (!result.changed) return null;

    await registry.tickerRepository.saveTicker(result.ticker);
    dispatch({ type: "UPDATE_TICKER", ticker: result.ticker });
    if (created) {
      registry.events.emit("ticker:added", {
        symbol: result.ticker.metadata.ticker,
        ticker: result.ticker,
      });
    }
    // As `watchlist add` prints it: FB now lists another security, Meta trades as META;
    // GOGL was Golden Ocean, now CMB.Tech's CMBT.
    return { symbol: result.ticker.metadata.ticker, ticker: result.ticker, note: tickerChangeLine(ready.change) ?? ready.formerIssuer?.note ?? null };
  }, [collectionId, collectionKind, dispatch]);

  /**
   * A pasted list: added as `watchlist add` adds it (`addSymbolList`), through the answers its check got, and one
   * notice in the CLI's words says what was added and what was left out, and why.
   */
  const submitList = useCallback(async (
    list: Extract<QuickAddValidation, { status: "list" }>,
  ) => {
    const registry = getSharedRegistry();
    const lookups = listLookups();
    if (!registry || !lookups) throw new Error("Ticker lookup unavailable.");
    if (collectionKind === "pane") return;
    const before = new Map(tickersRef.current);
    let formulas: Readonly<Record<string, WatchlistFormula>> = {};
    const { rows } = await addSymbolList({
      list: list.list,
      collection: { kind: collectionKind, id: collectionId },
      config: getState().config,
      dataProvider: await lookups,
      tickerRepository: registry.tickerRepository,
      getTickers: () => tickersRef.current,
      onSaved: (saved, found) => {
        dispatch({ type: "SET_TICKERS", tickers: withSavedTickers(getState().tickers, saved) });
        for (const ticker of saved) {
          const previous = before.get(ticker.metadata.ticker);
          if (!previous) registry.events.emit("ticker:added", { symbol: ticker.metadata.ticker, ticker });
        }
        formulas = found;
        if (Object.keys(found).length > 0) {
          const current = getState();
          applyConfig(current, dispatch, addWatchlistFormulas(current.config, collectionId, found, current.tickers.values()));
        }
      },
    });
    const added = rows.filter((row) => row.status === "added");
    const last = added.at(-1);
    if (last) onAdded(last.listing && formulas[last.listing] ? formulaRowKey(last.listing) : last.symbol ?? symbolInputKey(last.input));
    const report = describeListAdd(rows, { kind: collectionKind, name: collectionName }, list.list.repeated, list.list.notes);
    notify({ type: report.type, body: report.body, ...report.duration ? { duration: report.duration } : {} });
    // Something added, or nothing left to fix: done. Entries left out keep the row open on what to fix.
    const left = rows.some((row) => row.status !== "added" && row.status !== "already_listed");
    if (added.length > 0 || !left) closeAfterAdd();
    else {
      setValidation({ ...list, rows });
      queueMicrotask(() => inputRef.current?.focus?.());
    }
  }, [closeAfterAdd, collectionId, collectionKind, collectionName, dispatch, getState, listLookups, notify, onAdded]);

  /** A ratio or a spread joins the list itself, not the saved tickers. */
  const submitFormula = useCallback(({ found, listed }: Extract<QuickAddValidation, { status: "formula" }>) => {
    if (collectionKind === "pane") return;
    const { key, formula, notes } = found;
    const { config, tickers: loaded } = getState();
    const next = listed ? config : addWatchlistFormulas(config, collectionId, { [key]: formula }, loaded.values());
    const named = { symbol: formula.expression, collection: collectionName };
    if (next === config) notify({ type: "info", body: tf("{symbol} is already in {collection}.", named) });
    else {
      applyConfig(getState(), dispatch, next);
      onAdded(formulaRowKey(key));
      notify({ type: "success", body: [tf("Added {symbol} to {collection}.", named), ...notes].join("\n") });
    }
    closeAfterAdd();
  }, [closeAfterAdd, collectionId, collectionKind, collectionName, dispatch, getState, notify, onAdded]);

  useEffect(() => () => { validationSeqRef.current += 1; }, [collectionKind, collectionId]);

  const dialog = useDialog();
  const submitInput = useCallback(async (submittedValue?: string) => {
    const value = submittedValue ?? inputValue;
    const query = normalizeQuickAddQuery(value);
    if (!query || submitting) return;
    if (!picking && needsListingPicker(query)) {
      handOffListingChoice(query);
      return;
    }

    const sequence = validationSeqRef.current;
    let selectionTickers: Map<string, TickerRecord> | undefined;
    setSubmitting(true);
    try {
      let currentValidation = (
        validation.query === query
        && ["ready", "duplicate", "formula", "list", "choose"].includes(validation.status)
      )
        ? validation
        : await validateInput(value);
      if (currentValidation.status === "list") {
        await submitList(currentValidation);
        return;
      }
      if (currentValidation.status === "formula") {
        submitFormula(currentValidation);
        return;
      }
      if (currentValidation.status === "choose") {
        if (!currentValidation.listings) {
          handOffListingChoice(listingChoiceQuery(query) ? query : `${query}:`);
          return;
        }
        if (sequence !== validationSeqRef.current) return;
        const listings = currentValidation.listings;
        const key = await choiceDialog(dialog, {
          title: tf("Choose listing for {symbol}", { symbol: currentValidation.query }),
          // The list truncates the label first. Keep the exchange-qualified code in the fixed column.
          choices: listings.map(({ key, name, disabled, verify, description }) => verify ? {
            id: key, label: disabled ? t("Delisted") + " · " + name : name, detail: displayTickerKey(key),
            description: description ?? (verify.type === "INDEX" ? t("Index") : verify.currency), disabled, translate: false,
          } : { id: key, label: displayTickerKey(key), detail: name }),
        });
        const selected = listings.find((listing) => listing.key === key);
        if (!selected || selected.disabled || sequence !== validationSeqRef.current) return;
        if (selected.verify) selectionTickers = tickersRef.current;
        currentValidation = await validateQuery(selected.key, selected);
        if (sequence !== validationSeqRef.current) return;
        if (currentValidation.status === "list" || currentValidation.status === "choose" || currentValidation.status === "formula") return;
      }
      setValidation(currentValidation);

      if (currentValidation.status === "duplicate") {
        if (picking) return;
        notify({
          type: "info",
          body: tf("{symbol} is already in {collection}.", {
            symbol: currentValidation.symbol,
            collection: collectionName,
          }),
        });
        closeAfterAdd();
        return;
      }
      if (currentValidation.status !== "ready") {
        const body = currentValidation.status === "idle"
          ? "Ticker symbol is required."
          : currentValidation.status === "checking"
            ? "Ticker lookup is still in progress."
            : currentValidation.message;
        if (body !== QUICK_ADD_REFUSAL || width < 48) notify({ type: "error", body: t(body) });
        // Only a symbol nothing lists leaves the field. A lookup that failed (offline) keeps what was typed, to try again.
        if (currentValidation.status === "missing") clearFailedInput(currentValidation);
        return;
      }

      const registry = getSharedRegistry();
      if (!registry) {
        notify({ type: "error", body: t("Ticker lookup unavailable.") });
        return;
      }
      // A symbol a pasted list leaves for a choice (its company moved or its line stopped trading) is not added alone
      // either: the notice says why and what to add instead, as the command bar's add says it.
      const choice = await refuseTypedChoice(currentValidation.query, { tickerRepository: registry.tickerRepository, dataProvider: registry.marketData },
        (body, options) => notify({ body, ...options }));
      if (choice.refused) return;
      if (picking) {
        onAdded(currentValidation.symbol);
        return;
      }
      if (sequence !== validationSeqRef.current) return;
      const { config, tickers: latest } = getState();
      if (selectionTickers && latest !== selectionTickers) throw new Error("Saved listings changed");
      const writable = collectionKind === "portfolio"
        ? config.portfolios.some((portfolio) => portfolio.id === collectionId && isManualPortfolio(portfolio))
        : config.watchlists.some((list) => list.id === collectionId);
      if (!writable) return;
      const added = await addReady(currentValidation);
      if (!added) {
        notify({
          type: "info",
          body: tf("{symbol} is already in {collection}.", {
            symbol: currentValidation.symbol,
            collection: collectionName,
          }),
        });
        closeAfterAdd();
        return;
      }

      onAdded(added.symbol);
      const body = tf("Added {symbol} to {collection}.", {
        symbol: added.symbol,
        collection: collectionName,
      });
      notify({ type: "success", body: added.note ? `${body} ${added.note}.` : body });
      closeAfterAdd();
      // A holding added with no shares: its position form is next, Esc to skip.
      if (collectionKind === "portfolio") offerPortfolioPosition(getState().config, added.ticker, collectionId);
    } catch {
      setValidation({ status: "error", query, message: "Ticker add failed" });
      notify({ type: "error", body: tf("Failed to add {symbol}.", { symbol: query }) });
    } finally {
      setSubmitting(false);
    }
  }, [
    addReady,
    clearFailedInput,
    closeAfterAdd,
    collectionId,
    collectionKind,
    collectionName,
    dialog,
    getState,
    handOffListingChoice,
    inputValue,
    notify,
    onAdded,
    submitFormula,
    submitList,
    submitting,
    validateInput,
    validateQuery,
    validation,
    width,
  ]);

  useShortcut((event) => {
    if (!focused) return;

    if (inputFocused) {
      if (event.name === "escape") {
        event.preventDefault?.();
        event.stopPropagation?.();
        resetInput();
        blurInput();
      }
      return;
    }

    if (event.targetEditable) return;

    // `a` is the footer's hint below; `n` reaches the same row.
    if (isPlainKey(event, "a", "n")) {
      event.preventDefault?.();
      event.stopPropagation?.();
      focusInput();
    }
  }, { phase: "before", allowEditable: true, enabled: !picking });

  // The row shows only its placeholder, so the footer says which key reaches it.
  usePaneFooter("portfolio-list:quick-add", () => ({
    hints: picking || inputFocused ? [] : [{ id: "add", key: QUICK_ADD_KEY, label: translatedHintLabel("Add", "dd"), onPress: focusInput }],
  }), [focusInput, inputFocused, picking]);

  const submit = (value?: string) => {
    submitInput(value).catch(logFailure("portfolio-list.quick-add", "Submit ticker failed"));
  };
  const field = (
    <InlineQuickAddRow
      value={inputValue}
      active={inputFocused}
      paneFocused={focused}
      width={width}
      placeholder={t("ticker")}
      inputRef={inputRef}
      // A pasted column or sheet row is one line of its entries, each line and cell one (Apple Inc, VOD LN).
      joinPastedLines={picking ? undefined : "list"}
      onFocusRequest={focusInput}
      // As typed: a list is read in its case (Apple Inc is a name, AAPL MSFT symbols); a query is normalized.
      onChange={setInputValue}
      onSubmit={submit}
      onFocus={() => setInputFocused(true)}
      onBlur={blurInput}
      onCancel={props.collectionKind === "pane" ? props.onCancel : () => {
        inputRef.current?.blur?.();
        resetInput();
        blurInput();
      }}
      preview={(
        <QuickAddPreview
          validation={validation}
          collectionKind={collectionKind}
          submitting={submitting}
          cleared={!inputValue}
        />
      )}
    />
  );
  if (props.collectionKind !== "pane") return field;
  return (
    <DialogFrame title="Add ticker" footer="Enter add · Esc cancel" desktopFooter={null}>
      <Box flexDirection="column" {...(nativePaneChrome ? { style: { width: fitDialogWidth(width) } } : { width })}>
        {field}
        <Box height={1} />
        <DialogActions>
          <Button label="Add" variant="primary" desktopShortcut="Enter" disabled={!inputValue.trim() || submitting} onPress={() => submit()} />
          <Button label="Cancel" variant="secondary" desktopShortcut="Esc" onPress={props.onCancel} />
        </DialogActions>
      </Box>
    </DialogFrame>
  );
}
