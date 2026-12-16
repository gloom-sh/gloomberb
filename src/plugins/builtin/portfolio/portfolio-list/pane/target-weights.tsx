import { useCallback, useRef } from "react";
import { usePaneFooter } from "../../../../../components";
import { textPromptDialog } from "../../../../../components/ui";
import { t, tf } from "../../../../../i18n";
import { collectionDisplayName } from "../../../../../i18n/workspace-names";
import {
  CASH_SYMBOL,
  describeTargetSum,
  formatAllocationWeight,
  holdingTarget,
  parseTargetWeight,
} from "../../../../../portfolio/allocation";
import { clearPortfolioTargetWeights, setPortfolioTargetWeight } from "../../../../../portfolio/mutations";
import { syncConfigActiveLayoutState, useAppDispatch, useAppStateRef } from "../../../../../state/app/context";
import { scheduleConfigSave } from "../../../../../state/config-save-scheduler";
import type { AppConfig } from "../../../../../types/config";
import type { Portfolio } from "../../../../../types/ticker";
import { useDialog } from "../../../../../ui/dialog";
import { logFailure } from "../../../../../utils/log-failure";
import { usePluginAppActions } from "../../../../runtime";
import { errorMessage } from "../../../../../utils/errors";

/** `t` sets the cursor row's target weight, Shift+T clears it: the pane menu shows both beside them. */
const SET_TARGET_KEY = "t";
const CLEAR_TARGET_KEY = "T";

/** The row a target goes on: a holding by its key, or the cash line. */
export interface TargetRow {
  /** The CASH row, the cash line; never a holding, whatever its symbol. */
  cash: boolean;
  /** The key the target is saved under: the ticker's, or CASH. */
  symbol: string;
  /** How the row reads in a message: AAPL, or Cash. */
  label: string;
  /** Its weight now, in percent, when known. */
  weight: number | null;
}

/** "AAPL in Family Office: weight 10.6%, target 8.0%." The dialog's first line. */
function describeRow(row: TargetRow, portfolio: Portfolio, config: AppConfig): string {
  const target = row.cash ? portfolio.targetWeights?.[CASH_SYMBOL] : holdingTarget(portfolio.targetWeights, row.symbol);
  const values = {
    row: row.cash ? t("Cash") : row.label,
    portfolio: collectionDisplayName(portfolio, config),
    target: target != null ? tf("target {weight}", { weight: formatAllocationWeight(target) }) : t("no target"),
  };
  return row.weight == null
    ? tf("{row} in {portfolio}: {target}.", values)
    : tf("{row} in {portfolio}: weight {weight}, {target}.", { ...values, weight: formatAllocationWeight(row.weight) });
}

/** The note under a change when the targets of the listed rows and cash do not add up to the whole. */
function targetSumNote(config: AppConfig, portfolioId: string, listed: ReadonlySet<string>): string | null {
  const portfolio = config.portfolios.find((entry) => entry.id === portfolioId);
  let sum: number | null = null;
  for (const [symbol, weight] of Object.entries(portfolio?.targetWeights ?? {})) {
    if (symbol === CASH_SYMBOL || listed.has(symbol)) sum = (sum ?? 0) + weight;
  }
  return describeTargetSum(sum);
}

/**
 * Setting and clearing the cursor row's target weight from PF, cash
 * included: `t` asks for the weight and Shift+T clears it, both in the pane
 * menu too. The same mutations `portfolio target set` and `target clear` save.
 * Nothing is offered without a portfolio or a row.
 */
export function useTargetWeightActions({
  portfolio,
  row,
  listedSymbols,
  enabled,
}: {
  portfolio: Portfolio | null;
  row: TargetRow | null;
  /** The book's rows by key, which the targets' sum counts. */
  listedSymbols: ReadonlySet<string>;
  enabled: boolean;
}) {
  const dialog = useDialog();
  const dispatch = useAppDispatch();
  const stateRef = useAppStateRef();
  const { notify } = usePluginAppActions();
  const busyRef = useRef(false);
  const latest = useRef({ portfolio, row, listedSymbols });
  latest.current = { portfolio, row, listedSymbols };

  // With the panes' live state in the layout, so the config keeps the cursor where the target was set.
  const save = useCallback((config: AppConfig) => {
    const state = stateRef.current;
    const synced = syncConfigActiveLayoutState(config, state.paneState, state.focusedPaneId);
    dispatch({ type: "SET_CONFIG", config: synced });
    scheduleConfigSave(synced);
  }, [dispatch, stateRef]);

  // A holding whose symbol is CASH: targets keep that key for the cash line, so it can take none.
  const refuseCashNamedHolding = useCallback((target: TargetRow, book: Portfolio) => {
    if (target.cash || target.symbol !== CASH_SYMBOL) return false;
    notify({ type: "info", body: tf("The holding CASH takes no target: a target on CASH is the cash line's in {portfolio}.", { portfolio: collectionDisplayName(book, stateRef.current.config) }) });
    return true;
  }, [notify, stateRef]);

  const setTarget = useCallback(async () => {
    const { portfolio: book, row: target, listedSymbols: listed } = latest.current;
    if (!book || !target || busyRef.current || refuseCashNamedHolding(target, book)) return;
    busyRef.current = true;
    try {
      const current = target.cash ? book.targetWeights?.[CASH_SYMBOL] : holdingTarget(book.targetWeights, target.symbol);
      const typed = await textPromptDialog(dialog, {
        title: t("Set Target Weight"),
        body: [describeRow(target, book, stateRef.current.config)],
        label: "Target",
        initialValue: current != null ? formatAllocationWeight(current).replace(/%$/, "") : "",
        placeholder: "12.5%",
        confirmLabel: "Set",
        logSource: "portfolio-list.target-weights",
        logMessage: "Open target weight prompt failed",
      });
      if (typed == null || !typed.trim()) return;
      let weight: number;
      try {
        weight = parseTargetWeight(typed);
      } catch (error) {
        notify({ type: "error", body: errorMessage(error) });
        return;
      }
      // The config as it is now, in case a sync changed it while the dialog was open.
      const next = setPortfolioTargetWeight(stateRef.current.config, book.id, target.symbol, weight);
      save(next);
      const note = targetSumNote(next, book.id, listed);
      const values = { row: target.label, portfolio: collectionDisplayName(book, stateRef.current.config), weight: formatAllocationWeight(weight) };
      notify({
        type: "success",
        body: [target.cash
          ? tf("Set the cash target in {portfolio} to {weight}.", values)
          : tf("Set the target for {row} in {portfolio} to {weight}.", values), note].filter(Boolean).join(" "),
      });
    } finally {
      busyRef.current = false;
    }
  }, [dialog, notify, refuseCashNamedHolding, save, stateRef]);

  // A dialog or save that fails says why, in the notice and the log.
  const promptTarget = useCallback(() => {
    setTarget().catch((error: unknown) => {
      notify({ type: "error", body: errorMessage(error) });
      logFailure("portfolio-list.targets", "Set target weight failed")(error);
    });
  }, [notify, setTarget]);

  const clearTarget = useCallback(() => {
    const { portfolio: book, row: target, listedSymbols: listed } = latest.current;
    if (!book || !target || refuseCashNamedHolding(target, book)) return;
    const { config: next, removed } = clearPortfolioTargetWeights(stateRef.current.config, book.id, target.symbol);
    const cash = target.cash;
    const values = { row: target.label, portfolio: collectionDisplayName(book, stateRef.current.config) };
    if (removed.length === 0) {
      notify({ type: "info", body: cash ? tf("{portfolio} has no cash target.", values) : tf("{portfolio} has no target for {row}.", values) });
      return;
    }
    save(next);
    const note = targetSumNote(next, book.id, listed);
    notify({
      type: "success",
      body: [cash ? tf("Cleared the cash target in {portfolio}.", values) : tf("Cleared the target for {row} in {portfolio}.", values), note]
        .filter(Boolean).join(" "),
    });
  }, [notify, refuseCashNamedHolding, save, stateRef]);

  const offered = enabled && !!portfolio && !!row;
  usePaneFooter("portfolio-list-targets", () => offered ? {
    menu: [
      { id: "set-target", label: t("Set Target Weight…"), accelerator: SET_TARGET_KEY, onSelect: promptTarget },
      { id: "clear-target", label: t("Clear Target"), accelerator: `Shift+${CLEAR_TARGET_KEY}`, onSelect: clearTarget },
    ],
    keys: [
      { id: "set-target", key: SET_TARGET_KEY, label: "", title: t("Set Target Weight"), onPress: promptTarget },
      { id: "clear-target", key: CLEAR_TARGET_KEY, label: "", title: t("Clear Target"), onPress: clearTarget },
    ],
  } : null, [clearTarget, offered, promptTarget]);
}
