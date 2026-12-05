import { useEffect, useRef, useState } from "react";
import { venueMarketLine } from "../../../../cli/pane-functions/freshness";
import { isAlwaysOpenExchange } from "../../../../market-data/market/freshness";
import { getPublishedUsEquitySession } from "../../../../market-data/published-us-sessions";
import { usePaneVisible } from "../../../../state/app/activity";
import { classifyInstrumentType, kindFromListingSyntax } from "../../../../tickers/instrument-kind";
import { zonedWallClockToUtcMs } from "../../../../utils/zoned-date-time";

/**
 * Listed US options trade on the regular equity calendar: single-stock equity options close at
 * 16:00 ET (13:00 on published early closes), while ETF/fund and broad-based index options trade
 * 15 minutes past the equity close to 16:15 ET (13:15 on published early closes).
 */
export interface OptionsSessionInstrument {
  symbol?: string | null;
  exchange?: string | null;
  instrumentType?: string | null;
}

interface OptionsSessionState {
  open: boolean;
  /** The next open or close, used to re-evaluate exactly at the boundary. */
  nextChangeAt: number | null;
}

const NEW_YORK = "America/New_York";
const DAY_MS = 86_400_000;
const NEW_YORK_DATE = new Intl.DateTimeFormat("en-CA", { timeZone: NEW_YORK, year: "numeric", month: "2-digit", day: "2-digit" });
/** Timers longer than this re-check instead of trusting a multi-day wait. */
const MAX_BOUNDARY_WAIT_MS = 6 * 60 * 60_000;
/** US ETF/fund and broad-based index options keep trading 15 minutes past the equity close. */
export const EXTENDED_US_OPTIONS_CLOSE_MS = 15 * 60_000;

/** Major US ETF/ETP option underlyings whose options trade until 16:15 ET when a quote omits `instrumentType`. */
const EXTENDED_CLOSE_ETF_SYMBOLS = new Set([
  "SPY", "QQQ", "IWM", "DIA", "VOO", "VTI", "IVV", "VEA", "VWO", "RSP", "MDY",
  "TLT", "IEF", "SHY", "LQD", "HYG", "JNK", "AGG", "BND",
  "GLD", "SLV", "IAU", "GDX", "GDXJ", "USO", "UNG",
  "EEM", "EFA", "FXI", "EWJ", "EWZ", "KWEB",
  "XLB", "XLC", "XLE", "XLF", "XLI", "XLK", "XLP", "XLRE", "XLU", "XLV", "XLY",
  "SMH", "SOXX", "XBI", "IBB", "XRT", "XHB", "XOP", "XME", "KRE", "ARKK",
  "TQQQ", "SQQQ", "UVXY", "SVXY", "VXX", "IBIT", "FBTC", "ETHA",
]);

/** Whether the US listed options for `instrument` trade 15 minutes past the equity close (16:15 ET / 13:15 ET early close). */
export function hasExtendedUsOptionsClose(instrument?: OptionsSessionInstrument | null): boolean {
  if (!instrument) return false;
  const kind = classifyInstrumentType(instrument.instrumentType);
  if (kind === "fund" || kind === "index") return true;
  if (kind != null) return false;
  const symbol = instrument.symbol?.trim().toUpperCase();
  if (!symbol) return false;
  if (kindFromListingSyntax(symbol, instrument.exchange ?? undefined) === "index") return true;
  return EXTENDED_CLOSE_ETF_SYMBOLS.has(symbol);
}

function newYorkDate(time: number): string {
  return NEW_YORK_DATE.format(time);
}

/** Published NYSE hours where covered; outside that range, weekdays 09:30 to 16:00 New York. */
function regularSession(date: string): { open: number; close: number } | null {
  const published = getPublishedUsEquitySession("NYSE", date);
  if (published) return published.kind === "session" ? { open: published.open, close: published.close } : null;
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  if (weekday === 0 || weekday === 6) return null;
  return {
    open: zonedWallClockToUtcMs(NEW_YORK, year, month, day, 9, 30, 0),
    close: zonedWallClockToUtcMs(NEW_YORK, year, month, day, 16, 0, 0),
  };
}

/** The instrument's own US listed options regular session (16:00 ET for equities; 16:15 ET for ETF/index options). */
export function regularUsOptionsSession(
  date: string,
  instrument?: OptionsSessionInstrument | null,
): { open: number; close: number } | null {
  const session = regularSession(date);
  if (!session) return null;
  return hasExtendedUsOptionsClose(instrument)
    ? { open: session.open, close: session.close + EXTENDED_US_OPTIONS_CLOSE_MS }
    : session;
}

function usOptionsSession(now: number, instrument?: OptionsSessionInstrument | null): OptionsSessionState {
  if (!Number.isFinite(now)) return { open: false, nextChangeAt: null };
  const date = newYorkDate(now);
  const today = regularUsOptionsSession(date, instrument);
  if (today && now >= today.open && now < today.close) return { open: true, nextChangeAt: today.close };
  if (today && now < today.open) return { open: false, nextChangeAt: today.open };
  // Calendar-date steps, so a daylight-saving day cannot skip or repeat a date.
  const midnight = Date.parse(`${date}T00:00:00Z`);
  for (let offset = 1; offset <= 10; offset += 1) {
    const next = regularUsOptionsSession(new Date(midnight + offset * DAY_MS).toISOString().slice(0, 10), instrument);
    if (next && next.open > now) return { open: false, nextChangeAt: next.open };
  }
  return { open: false, nextChangeAt: null };
}

/** Whether the US listed options regular session for `instrument` is currently open (16:00 ET equities, 16:15 ET ETF/index). */
export function isUsOptionsSessionOpen(now: number, instrument?: OptionsSessionInstrument | null): boolean {
  return usOptionsSession(now, instrument).open;
}

/** Most recent completed US regular options session for `instrument` whose close is at or before `now`. */
export function latestClosedUsOptionsSession(
  now: number,
  instrument?: OptionsSessionInstrument | null,
): { date: string; open: number; close: number } | null {
  if (!Number.isFinite(now)) return null;
  const date = newYorkDate(now);
  const midnight = Date.parse(`${date}T00:00:00Z`);
  for (let offset = 0; offset <= 10; offset += 1) {
    const candidate = new Date(midnight - offset * DAY_MS).toISOString().slice(0, 10);
    const session = regularUsOptionsSession(candidate, instrument);
    if (session && session.close <= now) return { date: candidate, ...session };
  }
  return null;
}

/**
 * Whether US listed options are currently closed at `now` for the given exchange/venue and instrument.
 * Always-open 24/7 venues (such as crypto option exchanges) return false.
 */
export function isUsOptionsClosed(
  now: number,
  exchange?: string,
  venue?: string,
  instrument?: OptionsSessionInstrument | null,
): boolean {
  if (venue || (exchange && isAlwaysOpenExchange(exchange))) return false;
  return !isUsOptionsSessionOpen(now, instrument);
}

/**
 * Outside the US options session, when it opens next on the status line's
 * clocks: `Mon 14:30 UTC, 09:30 ET` for a sentence, `Mon 14:30 UTC` for a
 * cell, both null when no calendar places the open. Null while options trade.
 */
export function usOptionsReopen(
  now: number,
  instrument?: OptionsSessionInstrument | null,
): { at: string | null; short: string | null } | null {
  if (usOptionsSession(now, instrument).open) return null;
  const line = venueMarketLine("NYSE", now);
  return { at: line?.reopens ?? null, short: line?.reopensShort ?? null };
}

/**
 * When a volatility view with nothing fitted outside the options session can
 * next read new quotes: `Options closed until Mon 14:30 UTC, 09:30 ET.` It
 * follows what the last session's quotes did (they did not pass cleaning),
 * and promises no surface: the next session's quotes may not pass either.
 */
export function optionsClosedText(reopen: { at: string | null }): string {
  return `Options closed${reopen.at ? ` until ${reopen.at}` : ""}.`;
}

/**
 * Cboe calculates VIX and its sibling indices from SPX options, which trade 15 minutes past the equity
 * close: a day's level settles at 16:15 New York (13:15 after an early close), not at the 16:00 bell.
 */
const INDEX_SETTLEMENT_LAG_MS = 15 * 60_000;

/**
 * Whether an index level dated `date` (its New York `YYYY-MM-DD`) is that session's settled close at
 * `now`, and when it settles if not yet.
 */
function indexCloseSettlement(date: string, now: number): { settled: boolean; settlesAt: number | null } {
  const session = regularSession(date);
  const settlesAt = session ? session.close + INDEX_SETTLEMENT_LAG_MS : Number.NaN;
  return Number.isFinite(settlesAt) ? { settled: now >= settlesAt, settlesAt } : { settled: true, settlesAt: null };
}

/** `indexCloseSettlement` for a pane, re-read at the settlement so a label turns to close without waiting on new data. */
export function useIndexCloseSettled(date: string | null | undefined): boolean {
  const [check, setCheck] = useState(0);
  const { settled, settlesAt } = date ? indexCloseSettlement(date, Date.now()) : { settled: true, settlesAt: null };
  useEffect(() => {
    if (settled || settlesAt == null) return;
    const wait = Math.min(MAX_BOUNDARY_WAIT_MS, Math.max(1_000, settlesAt - Date.now() + 250));
    const timer = setTimeout(() => setCheck((value) => value + 1), wait);
    return () => clearTimeout(timer);
  }, [settled, settlesAt, check]);
  return settled;
}

/** Whether the US options market for `instrument` is in its regular session. */
export function useOptionsSessionOpen(enabled = true, instrument?: OptionsSessionInstrument | null): boolean {
  const visible = usePaneVisible();
  const extended = hasExtendedUsOptionsClose(instrument);
  const sessionArg = extended ? { instrumentType: "ETF" } : null;
  const [state, setState] = useState(() => usOptionsSession(Date.now(), sessionArg));
  useEffect(() => {
    if (!enabled || !visible) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const update = () => {
      const now = Date.now();
      const next = usOptionsSession(now, sessionArg);
      setState((current) => current.open === next.open && current.nextChangeAt === next.nextChangeAt ? current : next);
      const wait = next.nextChangeAt == null ? MAX_BOUNDARY_WAIT_MS
        : Math.min(MAX_BOUNDARY_WAIT_MS, Math.max(1_000, next.nextChangeAt - now + 250));
      timer = setTimeout(update, wait);
    };
    update();
    return () => { if (timer) clearTimeout(timer); };
  }, [enabled, visible, extended]);
  // An answer from before its own boundary is recomputed rather than trusted.
  return state.nextChangeAt != null && Date.now() >= state.nextChangeAt ? usOptionsSession(Date.now(), sessionArg).open : state.open;
}

export interface LiveSessionRefresh {
  /** The refresh cycle is running, which is what "live" means. */
  live: boolean;
  /** Why the last refresh failed, until one succeeds or the cycle stops. */
  error: string | null;
}

function isCancellation(error: unknown): boolean {
  return !!error && typeof error === "object" && (error as { name?: unknown }).name === "AbortError";
}

/**
 * Calls `refresh` every `intervalMs` while enabled, the pane can be seen (the app is visible and the
 * pane is not covered) and the options market is open.
 */
export function useLiveSessionRefresh(
  refresh: () => void | Promise<unknown>,
  intervalMs: number,
  enabled: boolean,
  loadedAt?: number | null,
  instrument?: OptionsSessionInstrument | null,
): LiveSessionRefresh {
  const visible = usePaneVisible();
  const open = useOptionsSessionOpen(enabled, instrument);
  const active = enabled && visible && open;
  const [error, setError] = useState<string | null>(null);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const lastRef = useRef(Date.now());
  const loadedAtRef = useRef(loadedAt);
  loadedAtRef.current = loadedAt;
  useEffect(() => {
    if (!active) return;
    let inFlight = false;
    let cancelled = false;
    // A load the caller finished itself counts as the latest refresh.
    if (loadedAtRef.current != null && loadedAtRef.current > lastRef.current) lastRef.current = loadedAtRef.current;
    const succeeded = () => { if (!cancelled) setError(null); };
    const failed = (failure: unknown) => {
      if (cancelled || isCancellation(failure)) return;
      const message = (failure instanceof Error ? failure.message : String(failure ?? "")).trim();
      setError(message || "Live refresh failed");
    };
    const run = () => {
      if (inFlight || cancelled) return;
      lastRef.current = Date.now();
      let pending: void | Promise<unknown>;
      try { pending = refreshRef.current(); } catch (failure) {
        failed(failure);
        return;
      }
      if (pending && typeof (pending as Promise<unknown>).then === "function") {
        inFlight = true;
        void (pending as Promise<unknown>).then(succeeded, failed).finally(() => { inFlight = false; });
      } else succeeded();
    };
    if (Date.now() - lastRef.current >= intervalMs) run();
    const timer = setInterval(run, intervalMs);
    // A stopped cycle's failure is old news: the pane's own loads take over.
    return () => { cancelled = true; clearInterval(timer); setError(null); };
  }, [active, intervalMs]);
  return { live: active, error: active ? error : null };
}

/** The latest value, published at most once per `intervalMs`. */
export function useThrottledValue<T>(value: T, intervalMs: number, resetKey?: unknown): T {
  const [state, setState] = useState(() => ({ value, key: resetKey }));
  const appliedAtRef = useRef(Date.now());
  const latestRef = useRef(value);
  latestRef.current = value;
  const keyChanged = !Object.is(state.key, resetKey);
  useEffect(() => {
    if (Object.is(state.value, value) && !keyChanged) return;
    const wait = keyChanged ? 0 : appliedAtRef.current + intervalMs - Date.now();
    const apply = () => {
      appliedAtRef.current = Date.now();
      setState({ value: latestRef.current, key: resetKey });
    };
    if (wait <= 0) { apply(); return; }
    const timer = setTimeout(apply, wait);
    return () => clearTimeout(timer);
  }, [value, resetKey, intervalMs, keyChanged, state.value]);
  return keyChanged ? value : state.value;
}
