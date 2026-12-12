import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { usePlanAccess } from "../../api-client/plan-access";
import { apiClient } from "../../api-client";
import type { AppPluginStateStorePort } from "../../core/app-service-ports";
import { t } from "../../i18n";
import type { MarketDataCoordinator } from "../../market-data/coordinator";
import type { InstrumentRef } from "../../market-data/request-types";
import { buildQuoteKey, resolveEntryData } from "../../market-data/selectors";
import { ALERTS_PLUGIN_ID } from "../../plugins/builtin/app/alerts/constants";
import { FIRED_LOG_KEY, type FiredAlert } from "../../plugins/builtin/app/alerts/fired-log";
import { firedAlertAction } from "../../plugins/builtin/app/alerts/fired-open";
import { reportedEarningsSnapshot, subscribeReportedEarnings, type ReportedEarningsSnapshot } from "../../plugins/builtin/equities/earnings/data/reported";
import type { PluginRegistry } from "../../plugins/registry";
import { useAppActive, useAppVisible } from "../../state/app/activity";
import { useAppDispatch, useAppGetState, useAppSelector } from "../../state/app/context";
import { scheduleConfigSave } from "../../state/config-save-scheduler";
import { useInlineTickerOpener } from "../../state/hooks/inline-tickers";
import { recordFunctionOpen, recordFunctionShown } from "../../telemetry/usage-counts";
import type { AppNotificationRequest } from "../../types/plugin";
import { logFailure } from "../../utils/log-failure";
import {
  alertsFiredSince,
  MIN_AWAY_MS,
  observeQuote,
  recapSince,
  reportsSince,
  trackedListings,
  visitScope,
  type TrackedListing,
  type VisitMove,
  type VisitObservation,
  type VisitReport,
} from "./model";
import { createVisitBaselineStore, VisitTracker } from "./visit-tracker";

/** How long the return waits for its quotes before it compares what it has. */
const COMPARE_WAIT_MS = 10_000;
/** Quotes ticking in batches are read once they settle, not on every tick. */
const SWEEP_DELAY_MS = 2_000;
/** How long after the return a report the panes read as out still joins the strip, or brings it up: their first reads. */
const REPORTS_JOIN_MS = 30_000;
/**
 * Ticker Research's Events > Earnings view, registered under its old id by the
 * research plugin (`registerTickerResearchTab` in plugins/builtin/research/index.tsx).
 */
const EARNINGS_TAB_ID = "corporate-actions";

/** Usage counts, by the strip's own names: never which tickers. */
const SHOWN_FUNCTION = "LASTVISIT";
const OPENED_FUNCTION = "LASTVISIT-OPEN";
const OFF_FUNCTION = "LASTVISIT-OFF";

const SINCE_LAST_VISIT_OFF_MESSAGE = "Since Last Visit is off. Turn it on again from the command bar: Since Last Visit.";

/** Who is signed in, as the visit is kept for: the API client unless a test says otherwise. */
interface VisitAccountSource {
  subscribe(listener: () => void): () => void;
  currentId(): string | null;
}

const apiAccount: VisitAccountSource = {
  subscribe: (listener) => apiClient.subscribeCurrentUser(listener),
  currentId: () => apiClient.getCurrentUser()?.id ?? null,
};

/** One thing the strip names: an alert that went off, a report that came out, a ticker that moved. */
export type SinceLastVisitItem =
  | { kind: "alert"; alert: FiredAlert }
  | { kind: "report"; report: VisitReport }
  | { kind: "move"; move: VisitMove; instrument: InstrumentRef };

export interface SinceLastVisit {
  /** The last visit and what happened since, while the strip has something to show; null otherwise. */
  recap: { seenAt: number; items: SinceLastVisitItem[] } | null;
  /** Hides the strip for this session. */
  hide(): void;
  /** Turns the strip off on this machine, with a toast that can undo it. */
  turnOff(): void;
  /**
   * Opens what an item names: a fired alert where its notice opens it (its listing, or an economic
   * release's row in the calendar, with its rule selected in ALRT), a report its company's earnings in Ticker Research, a moved ticker its research.
   */
  open(item: SinceLastVisitItem): void;
  /** The strip is on screen: counted once per session. */
  noteShown(): void;
}

/** The return, as compared once for an account: its last visit, when it came back, and the moves. */
interface VisitReturn {
  scope: string;
  seenAt: number;
  returnedAt: number;
  moves: VisitMove[];
}

interface UseSinceLastVisitOptions {
  /** This window shows the strip: the main window, with no setup or sign-in in front of the workspace. */
  active: boolean;
  marketData: Pick<MarketDataCoordinator, "getQuoteEntry" | "loadQuotesBatch" | "subscribeKeys">;
  pluginState: Pick<AppPluginStateStorePort, "get" | "set" | "delete" | "keys">;
  /** Settles once every plugin has registered: the signed-in account is known by then. */
  pluginsReady?: Promise<unknown>;
  /** The device's fired-alert log, and where a fired alert opens. */
  pluginRegistry: Pick<PluginRegistry, "getResumeState" | "subscribeResumeState" | "getTicker" | "pinTicker" | "showPane">;
  notify(request: AppNotificationRequest): void;
  account?: VisitAccountSource;
}

function usePromiseSettled(promise: Promise<unknown> | undefined): boolean {
  const [settled, setSettled] = useState(!promise);
  useEffect(() => {
    if (!promise) {
      setSettled(true);
      return;
    }
    let live = true;
    const done = () => {
      if (live) setSettled(true);
    };
    promise.then(done, done);
    return () => {
      live = false;
    };
  }, [promise]);
  return settled;
}

function currentObservations(
  listings: readonly TrackedListing[],
  marketData: Pick<MarketDataCoordinator, "getQuoteEntry">,
  now: number,
): Map<string, VisitObservation> {
  const current = new Map<string, VisitObservation>();
  for (const listing of listings) {
    const observation = observeQuote(listing.symbol, resolveEntryData(marketData.getQuoteEntry(listing.instrument)), now);
    if (observation) current.set(listing.key, observation);
  }
  return current;
}

/** The alerts and reports a shown return names beside its moves. */
interface ReturnNews {
  alerts: FiredAlert[];
  reports: VisitReport[];
}

const NO_NEWS: ReturnNews = { alerts: [], reports: [] };

interface ReturnNewsSource {
  subscribe(listener: () => void): () => void;
  read(): ReturnNews;
}

const IDLE_NEWS: ReturnNewsSource = { subscribe: () => () => {}, read: () => NO_NEWS };

const newsKey = ({ alerts, reports }: ReturnNews) => [
  ...alerts.map((alert) => alert.id),
  ...reports.map((report) => `${report.key}|${report.date}|${report.at}`),
].join("\n");

/**
 * What a shown return names beside its moves, read from the device's
 * fired-alert log and the reports read as out, and the same object until
 * that changes: a log written by a live scan, or a report read that is not
 * the user's, re-renders nothing. It listens only while it can change. The
 * alerts that went off while away can only leave (a rule re-armed or
 * deleted), so the log is followed only while one is named; reports join only
 * in the first `REPORTS_JOIN_MS` of the return, and past it one named can
 * only leave (another read of it says it may have been out earlier), so the
 * reports are followed until then and after it only while one is named. The
 * log is read from the state store once, then again only when it is written:
 * a render reads nothing from it.
 */
function returnNewsSource(
  visit: VisitReturn,
  listings: readonly TrackedListing[],
  registry: UseSinceLastVisitOptions["pluginRegistry"],
): ReturnNewsSource {
  const rows = listings.map((listing) => ({ key: listing.key, symbol: listing.symbol, exchange: listing.instrument.exchange }));
  const readBy = visit.returnedAt + REPORTS_JOIN_MS;
  let log: { entries: unknown } | null = null;
  let last: { entries: unknown; reported: ReportedEarningsSnapshot; news: ReturnNews } | null = null;
  const read = (): ReturnNews => {
    log ??= { entries: registry.getResumeState(ALERTS_PLUGIN_ID, FIRED_LOG_KEY) };
    const { entries } = log;
    const reported = reportedEarningsSnapshot();
    if (last && last.entries === entries && last.reported === reported) return last.news;
    const next: ReturnNews = {
      alerts: alertsFiredSince(entries, visit.seenAt, visit.returnedAt),
      reports: reportsSince(reported, rows, visit.seenAt, visit.returnedAt, readBy),
    };
    const news = last && newsKey(last.news) === newsKey(next) ? last.news : next;
    last = { entries, reported, news };
    return news;
  };
  const subscribe = (listener: () => void) => {
    const stops: (() => void)[] = [];
    // Written between the first read and here: read again.
    log = null;
    if (read().alerts.length > 0) {
      stops.push(registry.subscribeResumeState(ALERTS_PLUGIN_ID, FIRED_LOG_KEY, () => {
        log = null;
        listener();
      }));
    }
    const joining = readBy - Date.now();
    if (joining > 0 || read().reports.length > 0) {
      // Past the first seconds nothing joins: with no report named there is nothing left to follow.
      const settle = () => {
        if (read().reports.length === 0) stop();
      };
      const stop = subscribeReportedEarnings(() => {
        listener();
        if (Date.now() >= readBy) settle();
      });
      const timer = joining > 0 ? setTimeout(settle, joining) : null;
      stops.push(() => {
        if (timer != null) clearTimeout(timer);
        stop();
      });
    }
    return () => {
      for (const stop of stops) stop();
    };
  };
  return { subscribe, read };
}

/**
 * The returning-user strip's session: which account's last visit to read,
 * the one comparison of each account's return with it, and the prices this
 * visit keeps for the next one. See `./model.ts` for what counts as a move,
 * a fired alert and a report, and `./visit-tracker.ts` for when the visit is
 * written.
 */
export function useSinceLastVisit({
  active,
  marketData,
  pluginState,
  pluginsReady,
  pluginRegistry,
  notify,
  account = apiAccount,
}: UseSinceLastVisitOptions): SinceLastVisit {
  const dispatch = useAppDispatch();
  const getState = useAppGetState();
  const { isTrialActive } = usePlanAccess();
  const enabled = useAppSelector((state) => state.config.sinceLastVisit !== false);
  const initialized = useAppSelector((state) => state.initialized);
  const portfolios = useAppSelector((state) => state.config.portfolios);
  const watchlists = useAppSelector((state) => state.config.watchlists);
  const tickers = useAppSelector((state) => state.tickers);
  const allTracked = useMemo(() => trackedListings({ portfolios, watchlists }, tickers), [portfolios, tickers, watchlists]);
  const trackedKey = allTracked.map((listing) => listing.key).join("\n");
  // A ticker refresh replaces the map without changing which listings are tracked.
  const tracked = useMemo(() => allTracked, [trackedKey]);
  const trackedRef = useRef(tracked);
  trackedRef.current = tracked;

  const pluginsSettled = usePromiseSettled(pluginsReady);
  const scope = useSyncExternalStore(account.subscribe, () => visitScope(account.currentId()), () => visitScope(account.currentId()));
  const visible = useAppVisible();
  const focused = useAppActive();
  // In the app and looking at it: a hidden window, or a terminal in the
  // background, keeps ticking prices nobody saw.
  const present = visible && focused;
  const running = enabled && active && initialized && pluginsSettled;

  const store = useMemo(() => createVisitBaselineStore(pluginState), [pluginState]);
  const tracker = useMemo(() => new VisitTracker(store), [store]);
  useEffect(() => () => tracker.stop(), [tracker]);

  /** Each account's return is compared once per session; a re-enable or a flip back reuses it. */
  const compared = useRef(new Map<string, VisitReturn | null>());
  const [shown, setShown] = useState<VisitReturn | null>(null);
  const [hidden, setHidden] = useState(false);
  const countedShown = useRef(false);

  // Off forgets every stored visit; on again starts a new one.
  useEffect(() => {
    if (!enabled) tracker.forget();
  }, [enabled, tracker]);

  const [visitNumber, setVisitNumber] = useState(0);
  useEffect(() => {
    if (running && present && isTrialActive && tracker.resumeAfter(scope, MIN_AWAY_MS)) {
      compared.current.delete(scope);
      setShown(null);
      setVisitNumber((value) => value + 1);
    }
    tracker.setPresent(running && present);
  }, [isTrialActive, present, running, scope, tracker]);

  // The return: the last visit read once for this account, compared with the
  // quotes this session loads for it, before this visit may be written over it.
  useEffect(() => {
    if (!running) return;
    const baseline = tracker.begin(scope);
    if (compared.current.has(scope)) {
      tracker.allowSaving();
      return;
    }
    const listings = trackedRef.current;
    // Back after long enough: the moves need a last price of a listing still tracked, alerts and reports only the time.
    const returnedAt = Date.now();
    if (!baseline || !(returnedAt - baseline.seenAt >= MIN_AWAY_MS)) {
      compared.current.set(scope, null);
      tracker.allowSaving();
      return;
    }
    const priced = listings.filter((listing) => !!baseline.observations[listing.key]);
    let done = false;
    const settle = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const now = Date.now();
      // During a trial the reader can open the full list, even on quiet
      // days when none of their companies moved a whole percent.
      const current = currentObservations(trackedRef.current, marketData, now);
      const recap = recapSince(baseline, trackedRef.current, current, now,
        isTrialActive ? { minPercent: 0.01, limit: trackedRef.current.length } : undefined);
      const visit: VisitReturn = { scope, seenAt: baseline.seenAt, returnedAt, moves: recap?.moves ?? [] };
      compared.current.set(scope, visit);
      setShown(visit);
      tracker.allowSaving();
    };
    const timer = setTimeout(settle, priced.length > 0 ? COMPARE_WAIT_MS : 0);
    if (priced.length > 0) {
      marketData.loadQuotesBatch(listings.map((listing) => listing.instrument)).then(settle, (error: unknown) => {
        logFailure("since-last-visit", "Loading the return's quotes failed")(error);
        settle();
      });
    }
    return () => {
      // A result that lands after this (another account, turned off, gone) is not this return's.
      if (done) return;
      done = true;
      clearTimeout(timer);
    };
  }, [isTrialActive, marketData, running, scope, tracker, visitNumber]);

  // This visit's prices: whatever quotes the app has for the tracked listings,
  // read when they change while the user is in the app.
  useEffect(() => {
    if (!running) return;
    tracker.begin(scope);
    tracker.retain(new Set(tracked.map((listing) => listing.key)));
    let timer: ReturnType<typeof setTimeout> | null = null;
    const sweep = () => {
      timer = null;
      for (const [key, observation] of currentObservations(tracked, marketData, Date.now())) tracker.observe(key, observation);
    };
    sweep();
    const unsubscribe = marketData.subscribeKeys(tracked.map((listing) => buildQuoteKey(listing.instrument)), () => {
      timer ??= setTimeout(sweep, SWEEP_DELAY_MS);
    });
    return () => {
      unsubscribe();
      if (timer == null) return;
      clearTimeout(timer);
      sweep();
    };
  }, [marketData, present, running, scope, tracked, tracker]);

  // Not over setup or the sign-in gate, which can open in front of a strip already shown.
  const live = enabled && active && !hidden && shown?.scope === scope ? shown : null;
  const newsSource = useMemo(() => (live ? returnNewsSource(live, tracked, pluginRegistry) : IDLE_NEWS), [live, pluginRegistry, tracked]);
  // A rule re-armed or deleted since leaves the strip; a report read as out in the first seconds joins it.
  const news = useSyncExternalStore(newsSource.subscribe, newsSource.read, newsSource.read);
  const recap = useMemo(() => {
    if (!live) return null;
    const instruments = new Map(tracked.map((listing) => [listing.key, listing.instrument] as const));
    // A ticker taken out of the collections leaves the strip with it, its report too.
    const moves = live.moves.flatMap((move): SinceLastVisitItem[] => {
      const instrument = instruments.get(move.key);
      return instrument ? [{ kind: "move", move, instrument }] : [];
    });
    const items: SinceLastVisitItem[] = [
      ...news.alerts.map((alert): SinceLastVisitItem => ({ kind: "alert", alert })),
      ...news.reports.map((report): SinceLastVisitItem => ({ kind: "report", report })),
      ...moves,
    ];
    return items.length > 0 ? { seenAt: live.seenAt, items } : null;
  }, [live, news, tracked]);

  const setEnabled = useCallback((on: boolean) => {
    const current = getState().config;
    if ((current.sinceLastVisit !== false) === on) return;
    const { sinceLastVisit: _previous, ...rest } = current;
    dispatch({ type: "SET_CONFIG", config: on ? rest : { ...rest, sinceLastVisit: false } });
    // Assembled when the write fires, recent tickers included, as the app's own saves are.
    scheduleConfigSave(() => {
      const state = getState();
      return { ...state.config, recentTickers: state.recentTickers };
    });
  }, [dispatch, getState]);

  const hide = useCallback(() => {
    setHidden(true);
    // Seen: a restart now compares with this visit, not the one before.
    tracker.flush();
  }, [tracker]);

  const turnOff = useCallback(() => {
    setEnabled(false);
    recordFunctionOpen({ shortcut: OFF_FUNCTION, externalPluginId: null });
    notify({
      body: t(SINCE_LAST_VISIT_OFF_MESSAGE),
      type: "info",
      action: { label: t("Undo"), onClick: () => setEnabled(true) },
    });
  }, [notify, setEnabled]);

  const openTicker = useInlineTickerOpener();
  // A move or a report is on one of the user's own rows: it opens the listing the row is (AAA held on ASX).
  const open = useCallback((item: SinceLastVisitItem) => {
    recordFunctionOpen({ shortcut: OPENED_FUNCTION, externalPluginId: null });
    if (item.kind === "alert") {
      firedAlertAction(pluginRegistry, item.alert).onClick();
      return;
    }
    const symbol = item.kind === "move" ? item.move.symbol : item.report.symbol;
    openTicker(symbol, getState().tickers.get(symbol)?.metadata.exchange, item.kind === "report" ? EARNINGS_TAB_ID : undefined);
  }, [getState, openTicker, pluginRegistry]);

  const noteShown = useCallback(() => {
    if (countedShown.current) return;
    countedShown.current = true;
    recordFunctionShown({ shortcut: SHOWN_FUNCTION, externalPluginId: null });
  }, []);

  return useMemo(() => ({ recap, hide, turnOff, open, noteShown }), [hide, noteShown, open, recap, turnOff]);
}
