import { collectionDisplayName } from "../../../../../i18n/workspace-names";
import { createElement, useCallback, useRef, type ReactNode } from "react";
import { choiceDialog, textPromptDialog } from "../../../../../components/ui";
import { ConfirmDialog } from "../../../../../components/ui/confirm-dialog";
import { scopedText } from "../../../../../i18n/scoped-display";
import { t, tf } from "../../../../../i18n";
import { findNamedCollection } from "../../../../../portfolio/collection-name";
import { createManualPortfolio, isManualPortfolio } from "../../../../../portfolio/mutations";
import { defaultImportPortfolioName, partitionKeptHoldings, positionsImportSource } from "../../../../../portfolio/positions-import/describe";
import { MAX_POSITIONS_FILE_BYTES, parsePositionsBytes } from "../../../../../portfolio/positions-import/parse";
import { applyPositionsImportPlan, type PositionsImportChoice, type PositionsImportPlan } from "../../../../../portfolio/positions-import/plan";
import { displayTickerKey } from "../../../../../utils/exchanges";
import { syncConfigActiveLayoutState, useAppDispatch, useAppStateRef } from "../../../../../state/app/context";
import { scheduleConfigSave } from "../../../../../state/config-save-scheduler";
import type { AppConfig } from "../../../../../types/config";
import type { Portfolio, TickerRecord } from "../../../../../types/ticker";
import { useUiCapabilities } from "../../../../../ui";
import { useDialog } from "../../../../../ui/dialog";
import { logFailure } from "../../../../../utils/log-failure";
import { getSharedRegistry } from "../../../../registry";
import { usePluginAppActions } from "../../../../runtime";
import {
  POSITIONS_IMPORT_DIALOG_COLUMNS,
  PositionsImportDialog,
  type PositionsImportConfirmation,
  type PositionsImportPreview,
  type PositionsImportTarget,
} from "./dialog";
import { lookUpFilePositions, type PositionSymbolLookup } from "./lookup";
import { readPositionsFilePath } from "./read-file";
import { PositionsFileError } from "../../../../../portfolio/positions-import/cells";

/** The terminal dialog's border and padding, around the preview's columns. */
const TERMINAL_DIALOG_INSET = 6;
/** What the system file dialog offers: the formats brokers export positions in. */
const POSITIONS_FILE_TYPES = ".csv,.tsv,.txt,.xlsx,text/csv,text/tab-separated-values,text/plain,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

interface FileInputLike {
  click(): void;
  value: string;
  files: ArrayLike<File> | null;
}

/** A new portfolio's name, numbered past the ones taken: Fidelity, then Fidelity 2. */
function newPortfolioFor(config: AppConfig, name: string): { config: AppConfig; portfolio: Portfolio } {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return createManualPortfolio(config, attempt === 1 ? name : `${name} ${attempt}`, config.baseCurrency);
    } catch (error) {
      if (attempt >= 50) throw error;
    }
  }
}

function holdingsOf(tickers: ReadonlyMap<string, TickerRecord>, portfolioId: string): TickerRecord[] {
  return [...tickers.values()].filter((ticker) => ticker.metadata.portfolios.includes(portfolioId));
}

/**
 * Importing a broker's positions export into a portfolio, from the PF pane:
 * the desktop and the web pick the file with the system dialog, the terminal
 * asks for its path. The file is previewed before anything is saved.
 * `picker` is the desktop's hidden file input, for the pane to render.
 */
export function usePositionsImport({
  activePortfolio,
  onImported,
}: {
  /** The pane's portfolio, offered to merge into or replace when it is a manual one. */
  activePortfolio: Portfolio | null;
  /** The portfolio the positions went into, to show it. */
  onImported: (portfolioId: string) => void;
}): { start: () => void; picker: ReactNode } {
  const dialog = useDialog();
  const dispatch = useAppDispatch();
  const stateRef = useAppStateRef();
  const { notify } = usePluginAppActions();
  const { nativePaneChrome } = useUiCapabilities();
  const inputRef = useRef<FileInputLike | null>(null);
  const activeRef = useRef(activePortfolio);
  activeRef.current = activePortfolio;
  const onImportedRef = useRef(onImported);
  onImportedRef.current = onImported;

  const preview = useCallback(async (bytes: Uint8Array, fileName: string) => {
    const registry = getSharedRegistry();
    if (!registry) {
      notify({ type: "error", body: t("Ticker lookup unavailable.") });
      return;
    }
    let file;
    try {
      file = parsePositionsBytes(bytes);
    } catch (error) {
      if (!(error instanceof PositionsFileError)) throw error;
      // Activity errors are fixed messages from the positions parser. Workbook errors can contain vendor text.
      const message = error.problem === "activity" ? scopedText("positions:", error.message) : error.message;
      notify({ type: "error", body: `${fileName}: ${message}` });
      return;
    }
    const state = stateRef.current;
    const config = state.config;
    const defaultName = defaultImportPortfolioName(file.layout, fileName);
    const active = activeRef.current && isManualPortfolio(activeRef.current) ? activeRef.current : null;
    const named = findNamedCollection(config.portfolios, defaultName);
    const existingPortfolio = active ?? (named && isManualPortfolio(named) ? named : null);
    const existing = existingPortfolio ? {
      portfolio: existingPortfolio,
      displayName: collectionDisplayName(existingPortfolio, config),
      holdings: holdingsOf(state.tickers, existingPortfolio.id),
    } : null;
    const newPortfolio = newPortfolioFor(config, defaultName).portfolio;
    // An empty portfolio or the broker's own takes the file; another one keeps what it holds unless asked.
    const sameBroker = existingPortfolio?.name.toLowerCase() === defaultName.toLowerCase();
    const initialTarget: PositionsImportTarget = existing && (existing.holdings.length === 0 || sameBroker) ? "merge" : "new";
    const importPreview: PositionsImportPreview = {
      file,
      source: positionsImportSource(file.layout, fileName),
      newPortfolio,
      watchlists: config.watchlists.map(list => ({ id: list.id, name: collectionDisplayName(list, config) })),
      existing,
      initialTarget,
      baseCurrency: config.baseCurrency,
    };
    const positions = file.positions;
    const lookUp = () => lookUpFilePositions(positions, {
      tickers: stateRef.current.tickers,
      store: registry.tickerRepository,
      dataProvider: registry.marketData,
      zeroSummaries: file.ibkrZeroSummaries,
      skippedGroups: file.ibkrSkippedGroups,
      skippedRows: file.skipped,
    });

    // The listing of a position whose ISIN trades in several places: one of them, null to skip it, undefined to leave it.
    const pickListing = async (choice: PositionsImportChoice) => {
      const pickedIndex = choice.picked ? choice.options.findIndex((option) => option.ticker === choice.picked) : -1;
      const id = await choiceDialog(dialog, {
        closeOnClickOutside: false,
        title: tf("Listing of {label}", { label: choice.label }),
        choices: [
          ...choice.options.map((option, index) => ({
            id: String(index),
            label: displayTickerKey(option.ticker.metadata.ticker),
            detail: option.detail,
            description: option.ticker.metadata.name ?? undefined,
          })),
          { id: "skip", label: t("Skip it"), description: t("Leave this position out of the import") },
        ],
        selectedChoiceId: choice.picked === null ? "skip" : pickedIndex >= 0 ? String(pickedIndex) : undefined,
        logSource: "portfolio-list.positions-import",
        logMessage: "Open listing choice failed",
      });
      if (id === undefined) return undefined;
      return id === "skip" ? null : choice.options[Number(id)]?.ticker;
    };

    const confirm = async (request: PositionsImportConfirmation) => await dialog.prompt<boolean>({
      closeOnClickOutside: false,
      content: (context) => (
        <ConfirmDialog
          {...context}
          title={request.title}
          body={request.body}
          confirmLabel={request.confirmLabel}
          formButtons
          // The Enter that pressed Replace, held or pressed again, does not confirm: `y` or the button does.
          defaultAction="cancel"
        />
      ),
    }) === true;

    // The portfolio this preview made. Import again after a save that failed part way finishes in it, rather than making "Fidelity 2".
    let made: Portfolio | null = null;
    const commit = async (plan: PositionsImportPlan, _lookup: PositionSymbolLookup, target: PositionsImportTarget) => {
      // Another app or CLI can have saved a listing before the pane sees the change.
      const persisted = new Map((await registry.tickerRepository.loadAllTickers()).map((ticker) => [ticker.metadata.ticker, ticker]));
      const current = stateRef.current;
      let nextConfig = current.config;
      let portfolio: Portfolio;
      if (target === "new" || !existing) {
        const again = made && current.config.portfolios.find((entry) => entry.id === made!.id);
        if (again) {
          portfolio = again;
        } else {
          const created = newPortfolioFor(nextConfig, newPortfolio.name);
          nextConfig = created.config;
          portfolio = created.portfolio;
          made = portfolio;
        }
      } else {
        portfolio = existing.portfolio;
      }
      const holdings = target === "new" ? [] : holdingsOf(current.tickers, portfolio.id);
      const applied = applyPositionsImportPlan(plan, {
        portfolioId: portfolio.id,
        config: nextConfig,
        holdings,
        current: (key) => current.tickers.get(key),
        persisted,
      });
      const notifyMalformedKept = () => {
        if (target !== "replace") return;
        const { malformed } = partitionKeptHoldings(plan.kept);
        if (malformed.length === 0) return;
        const tickers = malformed.map((ticker) => ticker.metadata.ticker).join(", ");
        notify({
          type: "info",
          body: malformed.length === 1
            ? tf("Kept {ticker}: its saved exchange can't be read, so the import can't tell whether the file lists it. Remove it by hand if you no longer hold it.", { ticker: tickers })
            : tf("Kept {tickers}: their saved exchanges can't be read, so the import can't tell whether the file lists them. Remove them by hand if you no longer hold them.", { tickers }),
        });
      };
      if (applied.tickers.length === 0 && !applied.config) {
        notify({ type: "success", body: t("All positions already match the file.") });
        notifyMalformedKept();
        return;
      }
      const savedConfig = applied.config ?? (nextConfig === current.config ? null : nextConfig);
      if (savedConfig) {
        dispatch({ type: "SET_CONFIG", config: savedConfig });
        scheduleConfigSave(syncConfigActiveLayoutState(savedConfig, current.paneState, current.focusedPaneId));
      }
      for (const ticker of applied.tickers) {
        await registry.tickerRepository.saveTicker(ticker);
        dispatch({ type: "UPDATE_TICKER", ticker });
        if (!current.tickers.has(ticker.metadata.ticker)) {
          registry.events.emit("ticker:added", { symbol: ticker.metadata.ticker, ticker });
        }
      }
      onImportedRef.current(portfolio.id);
      const name = collectionDisplayName(portfolio, nextConfig);
      const total = target === "replace" ? plan.rows.length : plan.rows.filter((row) => !row.unchanged).length;
      const count = total === 1 ? t("1 position") : tf("{count} positions", { count: total });
      notify({
        type: "success",
        body: target === "replace"
          ? tf("Replaced the holdings of \"{name}\" with {count}.", { count, name })
          : tf("Imported {count} into \"{name}\".", { count, name }),
      });
      notifyMalformedKept();
    };

    await dialog.prompt<boolean>({
      closeOnClickOutside: false,
      style: { width: POSITIONS_IMPORT_DIALOG_COLUMNS + TERMINAL_DIALOG_INSET },
      content: (context) => (
        <PositionsImportDialog {...context} preview={importPreview} lookUp={lookUp} confirm={confirm} commit={commit} pickListing={pickListing} />
      ),
    });
  }, [dialog, dispatch, notify, stateRef]);

  const fail = useCallback((error: unknown) => {
    logFailure("portfolio-list.positions-import", "Import positions failed")(error);
    notify({ type: "error", body: error instanceof Error && error.message ? error.message : t("Could not read that file.") });
  }, [notify]);

  const askForPath = useCallback(async () => {
    const path = await textPromptDialog(dialog, {
      size: "large",
      title: "Import Positions",
      body: [t("Use a holdings export (CSV or Excel), not a trade history. Other tables need a Symbol (or ISIN) and Quantity.")],
      label: "File",
      placeholder: "~/Downloads/Positions.csv",
      confirmLabel: "Preview",
      footer: t("Enter preview · Esc cancel"),
      logSource: "portfolio-list.positions-import",
      logMessage: "Open import positions prompt failed",
    });
    if (!path) return;
    const read = await readPositionsFilePath(path);
    await preview(read.bytes, read.name);
  }, [dialog, preview]);

  const start = useCallback(() => {
    if (nativePaneChrome) {
      inputRef.current?.click();
      return;
    }
    askForPath().catch(fail);
  }, [askForPath, fail, nativePaneChrome]);

  const picker = nativePaneChrome ? createElement("input", {
    ref: (node: FileInputLike | null) => { inputRef.current = node; },
    type: "file",
    accept: POSITIONS_FILE_TYPES,
    tabIndex: -1,
    "aria-hidden": true,
    "data-gloom-role": "positions-import-input",
    style: { display: "none" },
    onChange: (event: { currentTarget: FileInputLike }) => {
      const input = event.currentTarget;
      const picked = input.files?.[0];
      // Cleared so picking the same file again still fires a change.
      input.value = "";
      if (!picked) return;
      if (picked.size > MAX_POSITIONS_FILE_BYTES) {
        notify({ type: "error", body: tf("{name} is too large to be a positions export.", { name: picked.name }) });
        return;
      }
      picked.arrayBuffer().then((buffer) => preview(new Uint8Array(buffer), picked.name)).catch(fail);
    },
  }) : null;

  return { start, picker };
}
