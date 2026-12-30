import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiClient } from "../../api-client";
import { assignInstallExperiment, confirmInstallExperiment } from "../../api-client/install-experiments";
import { usePlanAccess } from "../../api-client/plan-access";
import type { AppPluginStateStorePort } from "../../core/app-service-ports";
import { SECURITY_DESCRIPTION_SEARCH } from "../../core/state/app/command-bar-launch";
import { resolveTickerForPane } from "../../core/state/app/layout";
import { tf } from "../../i18n";
import type { PluginRegistry } from "../../plugins/registry";
import { useViewport } from "../../react/input";
import { useAppVisible } from "../../state/app/activity";
import { useAppDispatch, useAppSelector, type AppState } from "../../state/app/context";
import { recordFunctionOpen, recordFunctionShown } from "../../telemetry/usage-counts";
import { shortCompanyName } from "../../tickers/company-name";
import { TICKER_RESEARCH_PANE_ID } from "../../types/config";
import { parsePublicTickerKey } from "../../utils/exchanges";
import { displayWidth } from "../../utils/format";
import { logFailure } from "../../utils/log-failure";
import {
  comparisonFor,
  readStartHereRecord,
  START_HERE_ARMS,
  START_HERE_EXPERIMENT,
  START_HERE_STEPS,
  startHereShows,
  typedTicker,
  withStepDone,
  type StartHereArm,
  type StartHereRecord,
  type StartHereStep,
} from "./model";

const STATE_OWNER = "core.start-here";
const RECORD_KEY = "record";
/** A window shorter than this (in rows) keeps its rows for the panes: a phone on its side. */
const MIN_ROWS = 28;
/** How long the band stays once its steps are done. */
const FINISHED_MS = 10_000;
/** A longer company name is said by its ticker. */
const MAX_NAME_COLUMNS = 14;
/** An account older than this is no first visit, whatever the browser says. */
const NEW_ACCOUNT_MS = 86_400_000;

/** Usage counts, by the band's own names: never which company. */
const SHOWN_FUNCTION = "START";
const STEP_FUNCTION: Record<StartHereStep, string> = { company: "START-COMPANY", compare: "START-COMPARE", ask: "START-ASK" };
const DONE_FUNCTION = "START-DONE";
const CLOSE_FUNCTION = "START-CLOSE";

export interface StartHereOffer {
  /** A first visit's arm, asked for as the page loads; without one, only a band an earlier page began goes on. */
  arm?: Promise<StartHereArm | null>;
  /** The link asks to see it (`?start-here`): shown to anyone, counted nowhere. */
  preview: boolean;
}

/** What a page says about the band as it loads, for the browser app to hand to the app. */
export function startHereOffer(search: string, firstVisit: boolean): StartHereOffer {
  const preview = new URLSearchParams(search).has("start-here");
  return {
    preview,
    ...(firstVisit && !preview ? { arm: assignInstallExperiment(START_HERE_EXPERIMENT, START_HERE_ARMS) } : {}),
  };
}

export interface StartHere {
  /** What the band shows; null while there is none. */
  view: { done: readonly StartHereStep[]; company: string; versus: string; signedIn: boolean } | null;
  run(step: StartHereStep): void;
  close(): void;
}

interface UseStartHereOptions {
  offer?: StartHereOffer;
  /** The main window, with nothing in front of the workspace. */
  active: boolean;
  pluginState: Pick<AppPluginStateStorePort, "get" | "set">;
  pluginRegistry: Pick<PluginRegistry, "runCommandBarQuery">;
}

/** The companies whose research is open, newest last, on one line so that a render reads it as equal. */
function researchedSymbols(state: AppState): string {
  return state.config.layout.instances
    .filter((instance) => instance.paneId === TICKER_RESEARCH_PANE_ID)
    .flatMap((instance) => resolveTickerForPane(state, instance.instanceId) ?? [])
    .join("\n");
}

export function useStartHere({ offer, active, pluginState, pluginRegistry }: UseStartHereOptions): StartHere {
  const dispatch = useAppDispatch();
  const visible = useAppVisible();
  const { height } = useViewport();
  const ready = active && height >= MIN_ROWS;
  const [record, setRecord] = useState<StartHereRecord | null>(null);
  const keep = useCallback((next: StartHereRecord) => {
    setRecord(next);
    if (offer?.preview) return;
    try {
      pluginState.set(STATE_OWNER, RECORD_KEY, next);
    } catch (error) {
      logFailure("start-here", "Saving the band's state failed")(error);
    }
  }, [offer, pluginState]);

  // Asked once a page, when the band would show: what this browser kept, else the arm of a first visit.
  const asked = useRef(false);
  useEffect(() => {
    if (!offer || !ready || !visible || asked.current) return;
    asked.current = true;
    const start = (arm: StartHereArm): StartHereRecord => ({ arm, startedAt: Date.now(), done: [] });
    if (offer.preview) {
      setRecord(start("band"));
      return;
    }
    let kept: StartHereRecord | null = null;
    try {
      kept = readStartHereRecord(pluginState.get(STATE_OWNER, RECORD_KEY)?.value);
    } catch (error) {
      logFailure("start-here", "Reading the band's state failed")(error);
    }
    if (kept) {
      // Finished on an earlier page: nothing is left to say.
      if (kept.done.length < START_HERE_STEPS.length) setRecord(kept);
      return;
    }
    offer.arm?.then((arm) => {
      if (!arm) return;
      keep(start(arm));
      confirmInstallExperiment(START_HERE_EXPERIMENT, arm);
    }).catch(logFailure("start-here", "Starting the band failed"));
  }, [keep, offer, pluginState, ready, visible]);

  const { signedIn, emailVerified } = usePlanAccess();
  const created = Date.parse((signedIn && apiClient.getCurrentUser()?.createdAt) || "");
  const oldAccount = Date.now() - created > NEW_ACCOUNT_MS;
  const finished = record?.done.length === START_HERE_STEPS.length;
  const live = !!record && ready && !oldAccount && startHereShows(record, Date.now());

  const counted = useRef(false);
  useEffect(() => {
    if (!live || counted.current) return;
    counted.current = true;
    recordFunctionShown({ shortcut: SHOWN_FUNCTION, externalPluginId: null });
  }, [live]);

  const researched = useAppSelector((state) => (live ? researchedSymbols(state) : ""));
  const symbols = useMemo(() => researched.split("\n").filter(Boolean), [researched]);
  const first = useRef<ReadonlySet<string> | null>(null);
  // By ticker alone: a link's listing takes its venue once it is found (7203 becomes 7203:JPX).
  if (live && symbols.length > 0) first.current ??= new Set(symbols.map((key) => parsePublicTickerKey(key).symbol));
  const opened = symbols.findLast((key) => first.current && !first.current.has(parsePublicTickerKey(key).symbol));
  const symbol = opened ?? symbols[0] ?? "NVDA";
  const name = useAppSelector((state) => (live ? state.tickers.get(symbol)?.metadata.name : null)) ?? "";

  const finish = useCallback((step: StartHereStep) => {
    if (!record || record.done.includes(step)) return;
    const next = withStepDone(record, step);
    keep(next);
    if (next.done.length === START_HERE_STEPS.length) recordFunctionOpen({ shortcut: DONE_FUNCTION, externalPluginId: null });
  }, [keep, record]);
  useEffect(() => {
    if (live && opened) finish("company");
  }, [finish, live, opened]);
  // A question asked signed out waits behind the sign-in wall, so the step does too.
  const [asking, setAsking] = useState(false);
  useEffect(() => {
    if (live && asking && emailVerified) finish("ask");
  }, [asking, emailVerified, finish, live]);

  const dismiss = useCallback(() => {
    if (record) keep({ ...record, closed: true });
  }, [keep, record]);
  useEffect(() => {
    if (!live || !finished) return;
    const timer = setTimeout(dismiss, FINISHED_MS);
    return () => clearTimeout(timer);
  }, [dismiss, finished, live]);

  const short = shortCompanyName(name);
  const ticker = typedTicker(symbol);
  const company = short && displayWidth(short) <= MAX_NAME_COLUMNS ? short : ticker.split(":")[0]!;
  const versus = comparisonFor(symbol);
  const run = useCallback((step: StartHereStep) => {
    recordFunctionOpen({ shortcut: STEP_FUNCTION[step], externalPluginId: null });
    if (step === "company") {
      // Done once another company is open, however it was found.
      dispatch({ type: "SET_COMMAND_BAR", open: true, launch: { kind: "ticker-search", payload: SECURITY_DESCRIPTION_SEARCH } });
      return;
    }
    // Typed for them, so the bar shows the command that does it.
    if (step === "compare") {
      pluginRegistry.runCommandBarQuery(`CMP ${ticker}, ${versus.symbol}`);
      finish(step);
      return;
    }
    pluginRegistry.runCommandBarQuery(`ASKG ${tf("Why has {company} been moving lately?", { company })}`);
    setAsking(true);
  }, [company, dispatch, finish, pluginRegistry, ticker, versus.symbol]);
  const close = useCallback(() => {
    if (!finished) recordFunctionOpen({ shortcut: CLOSE_FUNCTION, externalPluginId: null });
    dismiss();
  }, [dismiss, finished]);

  const done = record?.done;
  return useMemo(() => ({
    view: live && done ? { done, company, versus: versus.name, signedIn } : null,
    run,
    close,
  }), [close, company, done, live, run, signedIn, versus.name]);
}
