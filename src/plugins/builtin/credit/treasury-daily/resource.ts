import { useCallback } from "react";
import { isTransientFailure } from "../../../../api-client/errors";
import { useAsyncResource } from "../../../../public/react";
import { fetchTreasuryCash, fetchTreasuryDebt, fetchTreasuryHistory } from "./client";
import { TREASURY_DAILY_PANE_ID } from "./model";

function useStatementSection<T>(section: string, read: (signal: AbortSignal, timeoutMs?: number) => Promise<T>, timeoutMs?: number) {
  const load = useCallback((_force: boolean, signal: AbortSignal) => read(signal, timeoutMs), [read, timeoutMs]);
  return useAsyncResource(load, {
    savedCopy: { key: [TREASURY_DAILY_PANE_ID, section] },
    clearOnError: (error) => !isTransientFailure(error),
    showSavedCopyFooter: false,
  });
}

export function useTreasuryDailyResources(timeoutMs?: number) {
  return {
    cash: useStatementSection("cash", fetchTreasuryCash, timeoutMs),
    debt: useStatementSection("debt", fetchTreasuryDebt, timeoutMs),
    history: useStatementSection("history", fetchTreasuryHistory, timeoutMs),
  };
}
