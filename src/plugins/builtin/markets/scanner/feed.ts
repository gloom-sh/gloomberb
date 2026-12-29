import { useAppLanguage } from "../../../../i18n/react";
import { useContext, useEffect, useMemo, useState } from "react";
import { zonedDateKey } from "../../../../utils/zoned-date-time";
import { apiClient } from "../../../../api-client";
import type {
  ScannerFlowPayload,
  ScannerHiloPayload,
  ScannerPayload,
} from "../../../../api-client";
import type { PaneFooterSegment } from "../../../../components";
import { tc, tf, t } from "../../../../i18n";
import { useCloudAccessFooter } from "../../../cloud-ui";
import { usePaneStatusFooter } from "../../../../components/layout/pane/status-footer";
import { CLOUD_QUOTE_DELAY_MINUTES, useCloudDisplayScope } from "../../../../api-client/plan-access";
import { useAppVisible } from "../../../../state/app/activity";
import { ScannerClientContext } from "../../shared/scanner-capture";
import { delayedFooterSegment } from "../../../../components/layout/pane/footer/model";
import { observationFooterSegment } from "../../../../components/layout/pane/footer/freshness";
import { useSavedCopyFooter } from "../../../../components/layout/pane/footer/registration";
import { deleteSavedCopy, readSavedCopy, writeSavedCopy } from "../../../../data/pane-saved-copies";
import { US_SCANNER_TIME_ZONE } from "./us-session";

export interface ScannerFeedState<T extends Pick<ScannerPayload, "status" | "access" | "delayMinutes">> {
  payload: T | null;
  /** True once the server refused the subscription (not signed in, or not Pro). */
  denied: boolean;
  deniedReason: string | null;
  savedAt?: number;
}

const INITIAL_STATE = { payload: null, denied: false, deniedReason: null } as const;

/** A saved HILO list belongs to one New York trading day; earlier dates are discarded. */
export function isHiloSavedCopyCurrent(payload: Pick<ScannerHiloPayload, "asOf">, tradingDay: string): boolean {
  return Number.isFinite(payload.asOf) && zonedDateKey(payload.asOf, US_SCANNER_TIME_ZONE) === tradingDay;
}

/** Feed identity that resets HILO state when the market closes, reopens, or rolls to a new New York date. */
export function scannerFeedIdentity(
  scanner: "hilo" | "flow",
  scope: string | null,
  closed: boolean,
  tradingDay?: string,
): string {
  if (closed) return "closed";
  return scanner === "hilo"
    ? JSON.stringify([scanner, scope, tradingDay ?? zonedDateKey(Date.now(), US_SCANNER_TIME_ZONE)])
    : JSON.stringify([scanner, scope]);
}

function useScannerFeed<T extends ScannerPayload>(
  scanner: "hilo" | "flow",
  closed = false,
  tradingDay?: string,
): ScannerFeedState<T> & { identity: string; cacheScope: string | null } {
  const scope = useCloudDisplayScope();
  const day = scanner === "hilo" ? (tradingDay ?? zonedDateKey(Date.now(), US_SCANNER_TIME_ZONE)) : undefined;
  const identity = scannerFeedIdentity(scanner, scope, closed, day);
  // A hidden app drops the subscription like every other stream; the last
  // payload stays on screen until the server resends on return.
  const appVisible = useAppVisible();
  const override = useContext(ScannerClientContext);
  const client = override ?? apiClient;
  const cacheScope = override || closed ? null : scope;
  const key = useMemo(() => cacheScope ? { key: ["scanner-feed", scanner, cacheScope] } : null, [cacheScope, scanner]);
  const open = () => {
    const saved = key ? readSavedCopy<T>(key) : null;
    // A saved HILO list belongs to one New York trading day. FLOW has its own history.
    const previousDay = scanner === "hilo" && saved && !isHiloSavedCopyCurrent(saved.value as ScannerHiloPayload, day!);
    const state: ScannerFeedState<T> = saved && !previousDay ? { ...INITIAL_STATE, payload: saved.value, savedAt: saved.fetchedAt } : INITIAL_STATE;
    return { identity, client, state };
  };
  const [current, setState] = useState(open);
  const view = current.identity === identity && current.client === client ? current : open();
  if (view !== current) setState(view);
  const { state } = view;

  useEffect(() => {
    if (closed || !appVisible || (!override && !scope)) return;
    let active = true;
    const unsubscribe = client.subscribeScanner(scanner, (event) => {
      if (!active) return;
      if (event.type === "denied") {
        if (key) deleteSavedCopy(key);
        setState({ identity, client, state: { ...INITIAL_STATE, denied: true, deniedReason: event.reason } });
        return;
      }
      const payload = event.payload as T;
      if (payload.status === "starting") return;
      if (key) writeSavedCopy(key, payload, Date.now(), 30_000);
      setState({ identity, client, state: { ...INITIAL_STATE, payload } });
    });
    return () => { active = false; unsubscribe(); };
  }, [appVisible, client, closed, identity, key, override, scanner, scope]);

  useSavedCopyFooter(state.savedAt, appVisible);
  return { ...state, identity, cacheScope };
}

export function useHiloFeed(closed: boolean, tradingDay?: string): ScannerFeedState<ScannerHiloPayload> {
  return useScannerFeed<ScannerHiloPayload>("hilo", closed, tradingDay);
}

export function useFlowFeed() {
  return useScannerFeed<ScannerFlowPayload>("flow");
}

/**
 * The only status a scanner pane can change between: the cloud entitlement this feed arrived on,
 * stream health while it is entitled, or the auth/entitlement refusal.
 */
export function useScannerStatusFooter(
  registrationId: string,
  state: ScannerFeedState<Pick<ScannerPayload, "status" | "access" | "delayMinutes"> & { asOf?: number | null }>,
  focused: boolean,
  extra: PaneFooterSegment | null = null,
  closed = false,
): void {
  const language = useAppLanguage();
  const delayed = state.payload?.access === "delayed";
  const { access, hint: upgradeHint, segment } = useCloudAccessFooter({
    delayLabel: tf("{count}m", { count: state.payload?.delayMinutes || CLOUD_QUOTE_DELAY_MINUTES }),
    degraded: delayed,
    focused,
    segmentId: `${registrationId}-access`,
    placement: `${registrationId}-footer`,
    shortcutScope: `${registrationId}:upgrade`,
  });

  const status = useMemo<PaneFooterSegment[]>(() => {
    if (state.denied) {
      return [{
        id: "scanner-status",
        inWords: state.deniedReason === "pro_required" ? "plan" : "act-now",
        parts: [{
          text: tc("scan:", state.deniedReason === "pro_required" ? "pro required" : "sign in required"),
          tone: "warning" as const,
        }],
      }];
    }
    const status = closed ? "closed" : state.payload?.status;
    // The feed connects in the background; nothing to report until it answers.
    if (!status || status === "starting" || state.savedAt != null && !closed) return [];
    // A live feed needs no word, and the header says when the market is closed.
    if (status === "live" || status === "closed") return [];
    return [{ id: "scanner-status", notice: t("The live scan has fallen behind, so its rows may be out of date."), parts: [{ text: tc("scan:", "degraded"), tone: "warning" as const }] }];
  }, [closed, delayed, language, state.denied, state.deniedReason, state.payload?.status, state.savedAt]);

  // The free delay segment stays visible even when focus moves and its shortcut disappears.
  // A trial segment shows the plan instead, so a delayed trial feed still needs its own label.
  const delayMinutes = delayed && (!segment || access.isTrialActive) ? state.payload?.delayMinutes || CLOUD_QUOTE_DELAY_MINUTES : null;
  const asOf = state.payload?.status !== "starting" ? state.payload?.asOf : null;
  const info = useMemo<PaneFooterSegment[]>(
    () => {
      const delay = delayMinutes != null ? delayedFooterSegment({
          id: "scanner-delay",
          detail: tf("{delay} delayed", { delay: tf("{count}m", { count: delayMinutes }) }),
          delay: tf("{count}m", { count: delayMinutes }),
        }) : null;
      const observed = observationFooterSegment(asOf);
      return [segment, delay, observed, ...status, extra].filter((item): item is PaneFooterSegment => item != null);
    },
    [asOf, delayMinutes, extra, language, segment, status, upgradeHint],
  );

  usePaneStatusFooter({ registrationId, info, hints: upgradeHint ? [upgradeHint] : undefined });
}
