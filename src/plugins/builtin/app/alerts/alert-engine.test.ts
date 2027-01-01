import { describe, expect, setSystemTime, test } from "bun:test";
import { OtherListingMiss, noProviderError, noteProviderMiss } from "../../../../sources/provider-errors";
import { createManualFrameDriver, DataFrameScheduler } from "../../../../market-data/frame-scheduler";
import { MarketDataCoordinator, setSharedMarketDataCoordinator } from "../../../../market-data/coordinator";
import { QuoteEventBatcher, unpackQuoteEvents } from "../../../../renderers/electrobun/shared/quote-event-batch";
import { AppPersistence } from "../../../../data/app-persistence";
import { quoteServedFromSavedCopy } from "../../../../data/saved-copies";
import { TickerRepository } from "../../../../data/ticker-repository";
import { createDefaultConfig } from "../../../../types/config";
import { PluginRegistry } from "../../../registry";
import { alertsPlugin } from "./index";
import { alertsCliCommand } from "./cli";
import { createTestCliContext } from "../../../../test-support/cli-context";
import { alertInstrument, alertQuoteAtTick, streamedAlertQuote } from "./live";
import type { AlertRule } from "./types";
import { ALERTS_KEY, ALERTS_PLUGIN_ID } from "./constants";
import { MOVE_ALERTS_KEY } from "./move";
import { buildQuoteKey } from "../../../../market-data/selectors";
import { getExtendedSessionDisplay } from "../../../../market-data/market/status";
import { resolveTickerFinancialsQuoteState } from "../../../../market-data/quotes/resolution";
import { priceBookTime } from "../../../../market-data/quotes/tick-listing";
import { carriesOtherPrices, foldStreamTick, originalTickListing, mergeStreamTickRanges, quoteAtStreamTick, readStreamTickRange, rememberTickListing, replayTicksSince, streamTickFreshness, streamTicksAsShown, type StreamTickRange } from "../../../../market-data/quotes/tick-range";
import type { Quote } from "../../../../types/financials";
import { alertQuoteError, alertVenue, conflictingAlertExchange, conflictingAlertReading, quoteVenue } from "../../../../market-data/quotes/alert-listing";
import { verifiedAlertReading } from "../../../../sync/alert-rules";
import { hkexCurrencyConflict } from "../../../../market-data/quotes/hkex-currency";
import { activePriceAlertsFor, addChartLevelAlert, addLevelAlert } from "./levels";
import { sameLevelListing, sameLevelRule, evaluateAlert, createAlert, editAlert, rearmAlert, serializeAlerts, deserializeAlerts, readAlertsStoreError, tickTrigger } from "./alert-engine";
import { useAlertTestClock as installAlertTestClock } from "./test-fixture";
import { parseAlertCommandValues } from "./command";
import { alertChangeEntry, appendFiredAlert, createFiredAlertRecorder, currentFiredLogKey, firedLogStateKey, readFiredAlerts, recordFiredAlertFor, type AlertLogAction, type FiredAlert, type FiredAlertInput } from "./fired-log";
import { firedAlertAction, firedRuleFromLog, openFiredRule } from "./fired-open";
import { clearAlertFocus, getAlertFocus } from "./focus";
import { clearCalendarReleaseRequest, getCalendarReleaseRequest } from "../../macro/econ/focus";
import { eventRuleNextLevel, levelRuleNextLevel } from "./next-level";
import { createResearchAlert, researchWizardFields } from "./research-builder";
import { normalizeWizardFields } from "../../../../components/command-bar/workflow/fields";
import { readResearchRule } from "./research-rules";
import { alertsFiredSince, type VisitBaseline } from "../../../../app/since-last-visit/model";
import { fitTerminalStrip } from "../../../../app/since-last-visit/terminal-fit";
import { VisitTracker } from "../../../../app/since-last-visit/visit-tracker";
import { sessionQuotes } from "../../../../test-support/test-fixture-session-quotes";
import { createTestQuote, createTestDataProvider, createTestFinancials } from "../../../../test-support/data-provider";
import { acceptAlertListing, alertQuote, displayOnlyQuoteAlertFields, isCurrentAlertQuote, resolveAlertQuote, moveQuoteFields, printedBeforeLastCheck, quoteAlertFields } from "./quotes";
import { moveNowText, parseMoveAddArgs, planMoveAlerts, quoteSavedListings, quoteTypedSymbols, watchlistListings } from "./cli-move";
import { judgeMove } from "./move";
import { acceptsAlertSession, FX_SESSIONS, regularSessionAlertQuote } from "./session";
import { alertReadingText, formatAlertHistoryValue, formatCurrentPrice, formatQuoteChecked, quoteAsOfText, quoteCheckedValue } from "./format";
import { resolveAlertWorkflowPrice } from "../../../../components/command-bar/workflow/alert";
import { MOVE_CHECKS_KEY, moveChecksOf, moveRuleOnly, readMoveChecks, withMoveChecks, type MoveCheck } from "./move-checks";

installAlertTestClock();

test("price and bulk move rules record the same close without replacing their check time", () => {
  const checkedAt = Date.parse("2026-12-04T20:00:00Z");
  setSystemTime(checkedAt);
  const closeAt = Date.parse("2026-12-04T16:40:00Z");
  const quote = createTestQuote({ symbol: "BT-A", exchangeName: "LSE", currency: "GBP", dataSource: "delayed",
    marketState: "CLOSED", changeSessionDate: "2026-12-04", lastUpdated: Date.parse("2026-12-04T18:15:00Z") });
  expect(quoteAlertFields(alertQuote(quote, quote.symbol), checkedAt)).toMatchObject({
    lastQuoteUpdatedAt: closeAt, lastQuoteClosed: true, lastCheckedAt: checkedAt,
  });
  const symbols = ["BT-A.L", "BT.A:LSE"];
  const plan = planMoveAlerts({ kind: "move", symbols, condition: "above", percent: 5 }, symbols.map((input) => ({
    input, listing: { symbol: input, exchange: "LSE" }, quote,
  })), [], checkedAt);
  expect(plan.added).toHaveLength(1);
  expect(plan.sameListing).toHaveLength(1);
  expect(withMoveChecks(plan.added, readMoveChecks(moveChecksOf(plan.added)))[0]).toMatchObject({
    lastQuoteUpdatedAt: closeAt, lastQuoteClosed: true, lastCheckedAt: checkedAt,
  });
  const extendedAt = Date.parse("2026-12-04T22:00:00Z");
  const afterHours = createTestQuote({ exchangeName: "NASDAQ", marketState: "POST", changeSessionDate: "2026-12-04",
    lastUpdated: extendedAt, regularClose: 100, regularCloseSessionDate: "2026-12-04", postMarketPrice: 101, postMarketChange: 1, extendedSessionPrint: true });
  setSystemTime(extendedAt);
  expect(quoteAlertFields(alertQuote(afterHours, "AAPL"), extendedAt)).toMatchObject({
    lastCheckedPrice: 101, lastQuoteUpdatedAt: extendedAt, lastQuoteSession: "POST",
  });
});

test("a level alert goes off past its level, never at it, and a crossing needs the price before", () => {
  const above = createAlert("AAPL", "above", 200);
  expect([199, 200, 201].map((price) => evaluateAlert(above, price))).toEqual([false, false, true]);
  const below = createAlert("AAPL", "below", 150);
  expect([151, 150, 149].map((price) => evaluateAlert(below, price))).toEqual([false, false, true]);
  const crosses = createAlert("AAPL", "crosses", 180);
  expect(evaluateAlert(crosses, 185)).toBe(false);
  expect(evaluateAlert({ ...crosses, lastCheckedPrice: 175 }, 185)).toBe(true);
  expect(evaluateAlert({ ...crosses, lastCheckedPrice: 185 }, 175)).toBe(true);
  expect(evaluateAlert({ ...above, status: "triggered" }, 999)).toBe(false);
});

test("mixed desktop batches carry each counter's own ticks through a later frame", () => {
  const tick = (price: number, currency: string) => createTestQuote({
    symbol: "0700", exchangeName: "HKEX", delivery: "stream", price, currency, marketState: "REGULAR",
  });
  const first = tick(612, "HKD"), bad = tick(353, "CNY"), last = tick(390, "HKD");
  const mixed = foldStreamTick(foldStreamTick(null, first), bad)!;
  expect(carriesOtherPrices(mixed)).toBe(true);
  const { quote: _quote, ...wire } = mixed;
  const restored = readStreamTickRange(JSON.parse(JSON.stringify(wire)), bad)!;
  expect(restored.others?.[0]?.quote).toMatchObject({ price: 612, currency: "HKD" });
  const merged = mergeStreamTickRanges(restored, foldStreamTick(null, last)!);
  const shown = streamTicksAsShown(merged, last)!;
  expect(shown).toMatchObject({ low: { price: 390 }, high: { price: 612 }, last: 390 });
  expect(shown.regular?.high.price).toBe(612);
  expect(shown.others?.[0]?.high.price).toBe(353);
});

test("the ticks a frame folds in set off a price alert exactly when one of them, judged in turn, would", () => {
  // A fixed sequence of draws, so every run checks the same cases.
  let seed = 7;
  const draw = (count: number) => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((seed / 2_147_483_648) * count);
  };
  // Prices on and either side of the level, where touching it counts as either side.
  const prices = [98, 99, 100, 101, 102];
  const range = (part: number[]) => part.reduce<StreamTickRange | null>((ticks, price) => foldStreamTick(ticks, createTestQuote({ price })), null);
  for (let run = 0; run < 3_000; run += 1) {
    const sequence = Array.from({ length: 1 + draw(6) }, () => prices[draw(prices.length)]!);
    const from = prices[draw(prices.length)]!;
    // Split over two frames, as a key held off screen gathers them.
    const cut = draw(sequence.length);
    const first = range(sequence.slice(0, cut));
    const ticks = mergeStreamTickRanges(first ?? undefined, range(sequence.slice(cut))!);
    for (const condition of ["above", "below", "crosses"] as const) {
      const alert = { ...createAlert("AAPL", condition, 100), lastCheckedPrice: from };
      let previous = from;
      const byTick = sequence.some((price) => {
        const fired = evaluateAlert({ ...alert, lastCheckedPrice: previous }, price);
        previous = price;
        return fired;
      });
      const tick = tickTrigger(alert, ticks);
      expect({ sequence, from, condition, fired: tick !== null }).toEqual({ sequence, from, condition, fired: byTick });
      // The price it notes is one that crossed.
      if (tick) expect(tick.price).not.toBe(100);
    }
  }
});

describe("editAlert", () => {
  test("keeps identity, re-arms, and clears trigger/quote lifecycle state", () => {
    const alert = {
      ...createAlert("aapl", "above", 200, "NASDAQ"),
      message: "watch this",
      status: "triggered" as const,
      triggeredAt: 123,
      lastCheckedPrice: 205,
      lastCheckedAt: 124,
      lastCheckError: "boom",
      lastQuoteUpdatedAt: 125,
      lastQuoteSource: "live" as const,
      lastQuoteProviderId: "gloom",
    };

    const edited = editAlert(alert, "aapl", "crosses", 180);

    expect(edited).toEqual({
      id: alert.id,
      symbol: "AAPL",
      exchange: "NASDAQ",
      condition: "crosses",
      targetPrice: 180,
      createdAt: alert.createdAt,
      armedAt: expect.any(Number),
      status: "active",
      message: "watch this",
    });
    // A stale lastCheckedPrice would make `crosses` fire off the previous symbol's baseline.
    expect(evaluateAlert(edited, 185)).toBe(false);
  });

  test("rearming a crosses alert drops the old quote baseline", () => {
    const alert = {
      ...createAlert("AAPL", "crosses", 180),
      armedAt: 1,
      status: "triggered" as const,
      triggeredAt: 123,
      lastCheckedPrice: 185,
    };

    const rearmed = rearmAlert(alert);

    expect(rearmed.status).toBe("active");
    expect(rearmed.lastCheckedPrice).toBeUndefined();
    expect(evaluateAlert(rearmed, 175)).toBe(false);
    // Same id, new arming: the cloud emails a trigger once per id and armedAt.
    expect(rearmed.id).toBe(alert.id);
    expect(rearmed.armedAt!).toBeGreaterThan(alert.armedAt);
  });

  test("qualifying a bare rule cannot assign its unverified unit to the new venue", () => {
    const alert = { ...createAlert("VOD", "above", 0.8), lastQuoteCurrency: "USD", lastQuotePence: true as const };
    const edited = editAlert(alert, "VOD:LSE", "above", 0.8);
    expect(edited.exchange).toBe("LSE");
    expect(edited.lastQuoteCurrency).toBeUndefined();
    expect(edited.lastQuotePence).toBeUndefined();
  });

  test("drops the exchange when the symbol changes", () => {
    const alert = createAlert("AAPL", "above", 200, "NASDAQ");
    expect(editAlert(alert, "tsla", "above", 200).exchange).toBeUndefined();
  });
});

test("unreadable members and overflowing JSON numbers cannot be saved as a filtered list", () => {
  const legacy = { id: "old", symbol: "AAPL", condition: "above", targetPrice: 200, custom: { retained: true } };
  for (const raw of [
    JSON.stringify([legacy, null]),
    JSON.stringify([legacy, { id: "unfinished", symbol: "MSFT" }]),
    JSON.stringify([{ ...legacy, symbol: 42 }]),
    JSON.stringify([{ ...legacy, exchange: 42 }]),
    '[{"id":"overflow","symbol":"AAPL","condition":"above","targetPrice":1e400}]',
    JSON.stringify([legacy]).replace('true', '1e400'),
    { alerts: [legacy] },
    "null",
  ]) expect(readAlertsStoreError(raw)).not.toBeNull();
  // Older rows without newer lifecycle fields remain readable and keep unknown data.
  const raw = JSON.stringify([legacy]);
  expect(readAlertsStoreError(raw)).toBeNull();
  expect(serializeAlerts(deserializeAlerts(raw))).toBe(raw);
  for (const unset of [undefined, null, "", "[]"]) expect(readAlertsStoreError(unset)).toBeNull();
});

describe("a fired alert's notification", () => {
  const fired = (entry: Partial<FiredAlertInput> & Pick<FiredAlertInput, "kind" | "ruleId">): FiredAlertInput =>
    ({ rule: "", firedAt: Date.now(), value: null, quoteAt: null, source: null, ...entry });
  /** The app as a plugin's context reaches it: what was pinned, and which pane was shown. */
  const host = (saved: Record<string, string> = {}) => {
    const opened: unknown[] = [];
    const ctx = {
      getTicker: (symbol: string) => saved[symbol] ? { metadata: { exchange: saved[symbol] } } : null,
      pinTicker: (symbol: string, options?: { exchange?: string; floating?: boolean; paneType?: string }) => opened.push([symbol, options?.exchange ?? null, options?.paneType]),
      showPane: (pane: string) => opened.push(pane),
    } as unknown as Parameters<typeof firedAlertAction>[0];
    return { ctx, opened };
  };
  const open = (entry: Parameters<typeof firedAlertAction>[1], saved?: Record<string, string>) => {
    clearAlertFocus();
    clearCalendarReleaseRequest();
    const { ctx, opened } = host(saved);
    const action = firedAlertAction(ctx, entry);
    expect(action.label).toBe("Open");
    action.onClick();
    return { opened, focus: getAlertFocus() };
  };

  test("opens the listing it fired on, every kind alike, with its rule selected in ALRT", () => {
    // A US line under its bare symbol, where it is saved or not; a listing abroad keeps its venue, and never opens
    // the US line of the same symbol (BHP's NYSE receipt).
    expect(open(fired({ kind: "price", ruleId: "a", symbol: "AAPL" }))).toEqual({ opened: [["AAPL", null, "ticker-research"]], focus: { tab: "prices", id: "a" } });
    expect(open(fired({ kind: "move", ruleId: "b", symbol: "BHP:ASX", exchange: "ASX" }), { BHP: "NYSE" }).opened).toEqual([["BHP:XASX", "ASX", "ticker-research"]]);
    expect(open(fired({ kind: "rsi", ruleId: "c", symbol: "BHP:ASX", exchange: "ASX" }), { BHP: "ASX" }).opened).toEqual([["BHP", "ASX", "ticker-research"]]);
    expect(open(fired({ kind: "pe", ruleId: "d", symbol: "EWG", exchange: "ARCA" })).opened).toEqual([["EWG", "ARCA", "ticker-research"]]);
    // An Events rule on a company: its row is on Events, and a research rule's `US` names no venue.
    expect(open(fired({ kind: "iv_level", ruleId: "e", symbol: "SPY" }))).toEqual({ opened: [["SPY", null, "ticker-research"]], focus: { tab: "events", id: "e" } });
    expect(open(fired({ kind: "earnings_date", ruleId: "f", symbol: "NVDA", exchange: "US" })).opened).toEqual([["NVDA", null, "ticker-research"]]);
  });

  test("opens a release on its calendar row, ALRT's row with no listing or row, and a deleted rule's listing from the device's log", () => {
    // A release's reminder and its figures name the calendar's row: ECO on that row, with the rule selected in ALRT
    // for when it opens, where re-arm is one key away.
    expect(open(fired({ kind: "calendar_event", ruleId: "pmi", release: "row-pmi" })))
      .toEqual({ opened: ["econ-calendar"], focus: { tab: "events", id: "pmi" } });
    expect(getCalendarReleaseRequest()).toBe("row-pmi");
    expect(open(fired({ kind: "macro_event", ruleId: "cpi", value: 3.1, unit: "%", release: "row-cpi" })).opened).toEqual(["econ-calendar"]);
    expect(getCalendarReleaseRequest()).toBe("row-cpi");
    // A date the calendar does not list yet has no row to land on: ALRT, on the rule, and the calendar is asked nothing.
    expect(open(fired({ kind: "macro_event", ruleId: "fomc" }))).toEqual({ opened: ["alerts"], focus: { tab: "events", id: "fomc" } });
    expect(open(fired({ kind: "calendar_event", ruleId: "pmi" })).opened).toEqual(["alerts"]);
    expect(getCalendarReleaseRequest()).toBeNull();
    // An earnings alert is on a company, so its listing, whatever the calendar holds.
    expect(open(fired({ kind: "earnings_date", ruleId: "ern", symbol: "NVDA" })).opened).toEqual([["NVDA", null, "ticker-research"]]);
    // The log keeps the row with the alert: what opens it from there (Since Last Visit, a missed notice) lands on it too.
    const released = appendFiredAlert([], fired({ kind: "macro_event", ruleId: "cpi", release: "row-cpi" }));
    expect(readFiredAlerts(released)[0]?.release).toBe("row-cpi");
    expect(firedRuleFromLog(released, "cpi")).toEqual({ tab: "events", ruleId: "cpi", release: "row-cpi" });
    expect(open(readFiredAlerts(released)[0]!).opened).toEqual(["econ-calendar"]);
    expect(getCalendarReleaseRequest()).toBe("row-cpi");

    // A missed notice names its rule alone: the newest time it fired says where, whether the rule is still there or not.
    const log = appendFiredAlert(
      appendFiredAlert([], fired({ kind: "price", ruleId: "gone", symbol: "7203.T", firedAt: 1 })),
      fired({ kind: "price", ruleId: "gone", symbol: "BHP:ASX", exchange: "ASX", firedAt: 2 }),
    );
    expect(firedRuleFromLog(log, "gone")).toEqual({ tab: "prices", ruleId: "gone", symbol: "BHP:ASX", exchange: "ASX" });
    const calls: string[] = [];
    const pane = { openListing: (symbol: string, exchange?: string) => calls.push(`${symbol}|${exchange ?? ""}`), showPane: (id: string) => calls.push(id) };
    openFiredRule(pane, firedRuleFromLog(log, "gone"));
    // With nothing kept of it, ALRT itself, as before.
    openFiredRule(pane, firedRuleFromLog([], "unknown"));
    openFiredRule(pane, firedRuleFromLog("not a log", "unknown"));
    expect(calls).toEqual(["BHP:ASX|ASX", "alerts", "alerts"]);
    clearAlertFocus();
  });

  test("offers the next level as the add form on the same listing, kind and condition, the level left to type", () => {
    const rule = (alert: Partial<ReturnType<typeof createAlert>>) => ({ ...createAlert("AAPL", "above", 400), status: "triggered" as const, ...alert });
    // A listing abroad keeps its venue, however it was typed; a rule set by symbol alone names the venue it is read on.
    const price = levelRuleNextLevel(rule({ symbol: "BHP:ASX", exchange: "ASX", regularHoursOnly: true }))!;
    expect(price).toEqual({ commandId: "set-alert", values: { kind: "price", symbol: "BHP:ASX", condition: "above", "price:session": "regular" }, focus: "price" });
    expect(levelRuleNextLevel(rule({ symbol: "7203.T", lastQuoteExchange: "JPX", condition: "below" }))!.values).toEqual({ kind: "price", symbol: "7203:JPX", condition: "below" });
    // Sent with a level typed, it is a new alert of the same kind: nothing is made of it before.
    expect(parseAlertCommandValues(price.values)).toBeNull();
    expect(parseAlertCommandValues({ ...price.values, [price.focus]: "65" })).toEqual({ symbol: "BHP:ASX", condition: "above", price: 65, regularHoursOnly: true });

    const move = levelRuleNextLevel(rule({ symbol: "GBPUSD=X", condition: "crosses", targetPrice: 0.5, move: true }))!;
    expect(move.focus).toBe("move:percent");
    expect(parseAlertCommandValues({ ...move.values, [move.focus]: "1" })).toEqual({ symbol: "GBPUSD=X", condition: "crosses", price: 1, move: true });

    const rsi = levelRuleNextLevel(rule({ symbol: "NVDA", condition: "below", targetPrice: 30, metric: { kind: "rsi", period: 21 } }))!;
    expect(rsi.values["rsi:target"]).toBeUndefined();
    expect(parseAlertCommandValues({ ...rsi.values, [rsi.focus]: "25" })).toEqual({ symbol: "NVDA", condition: "below", price: 25, metric: { kind: "rsi", period: 21 } });
    const ratio = levelRuleNextLevel(rule({ symbol: "XLK", targetPrice: 0.25, metric: { kind: "rs_ratio", benchmark: "SPY", benchmarkExchange: "NYSEARCA" } }))!;
    expect(parseAlertCommandValues({ ...ratio.values, [ratio.focus]: "0.3" })).toMatchObject({ symbol: "XLK", condition: "above", price: 0.3, metric: { kind: "rs_ratio", benchmark: "SPY" } });
    // A cross, a close against its average and an RRG quadrant have no level to move.
    expect(levelRuleNextLevel(rule({ condition: "crosses", targetPrice: 0, metric: { kind: "ma_cross", period: 50, slowPeriod: 200, direction: "above" } }))).toBeNull();
    expect(levelRuleNextLevel(rule({ targetPrice: 0, metric: { kind: "close_ma", period: 200 } }))).toBeNull();
    expect(levelRuleNextLevel(rule({ condition: "crosses", targetPrice: 0, metric: { kind: "rrg", quadrant: "leading", benchmark: "SPY" } }))).toBeNull();

    // An IV level, the one Events rule with a level, through Add Event Alert's form.
    const iv = createResearchAlert("iv_level", { "iv_level:symbol": "spy", "iv_level:exchange": "ARCA", "iv_level:metric": "rr", "iv_level:direction": "below", "iv_level:threshold": "-4" });
    const next = eventRuleNextLevel(iv)!;
    expect(next).toEqual({ commandId: "set-event-alert", focus: "iv_level:threshold",
      values: { event: "iv_level", "iv_level:symbol": "SPY", "iv_level:exchange": "ARCA", "iv_level:metric": "rr", "iv_level:direction": "below" } });
    expect(readResearchRule("iv_level", createResearchAlert("iv_level", { ...next.values, [next.focus]: "-6" }).value))
      .toMatchObject({ symbol: "SPY", metric: "rr", direction: "below", threshold: -6 });
    expect(eventRuleNextLevel(createResearchAlert("earnings_date", { "earnings_date:symbol": "AAPL", "earnings_date:leadDays": "1" }))).toBeNull();
  });
});

describe("the Since Last Visit strip", () => {
  const at = (clock: string) => Date.parse(`2026-12-01T${clock}:00Z`);
  const went = (ruleId: string, clock: string, kind = "price"): FiredAlertInput =>
    ({ kind, ruleId, rule: `${ruleId} above 1`, firedAt: at(clock), value: 1, quoteAt: null, source: null });
  const changed = (action: AlertLogAction, ruleId: string, clock: string) => alertChangeEntry(action, { kind: "price", ruleId, rule: `${ruleId} above 1` }, at(clock));
  const log = (...inputs: FiredAlertInput[]) => inputs.reduce<FiredAlert[]>((entries, input) => appendFiredAlert(entries, input), []);
  /** Away from 10:00 to 14:00. */
  const named = (entries: unknown, limit?: number) => alertsFiredSince(entries, at("10:00"), at("14:00"), limit).map((entry) => `${entry.ruleId} ${entry.firedAt.slice(11, 16)}`);

  test("names the alerts that went off while away, once a rule, newest first, and none changed since or from a live scan", () => {
    // After the last visit and up to the return: one at the visit's own moment was seen then, one after the return is this visit's.
    expect(named(log(went("early", "09:59"), went("edge", "10:00"), went("in", "10:01"), went("back", "14:00"), went("after", "14:01"))))
      .toEqual(["back 14:00", "in 10:01"]);
    // A rule that went off more than once is named once, by its newest time; the strip takes the newest three.
    const busy = log(went("a", "10:30"), went("b", "11:00"), went("a", "12:00"), went("c", "12:30"), went("d", "13:00"));
    expect(named(busy)).toEqual(["d 13:00", "c 12:30", "a 12:00"]);
    expect(named(busy, 9)).toEqual(["d 13:00", "c 12:30", "a 12:00", "b 11:00"]);
    // Re-armed or deleted since it went off, during this visit too: no longer news. Creating a rule, or re-arming one
    // before it went off again, changes nothing.
    expect(named(log(
      went("rearmed", "11:00"), changed("rearmed", "rearmed", "11:30"),
      went("deleted", "11:10"), changed("deleted", "deleted", "13:59"),
      went("now", "11:50"), changed("rearmed", "now", "14:30"),
      changed("created", "new", "11:15"), went("new", "11:20"),
      went("again", "10:20"), changed("rearmed", "again", "10:40"), went("again", "11:40"),
    ), 9)).toEqual(["again 11:40", "new 11:20"]);
    // A live scan's matches are its own pane's, and a log that does not read names nothing.
    expect(named(log(went("scan", "12:00", "live_scan"), went("level", "12:10")))).toEqual(["level 12:10"]);
    expect(named("not a log")).toEqual([]);
  });

  test("a long absence reloads only the returning account's saved prices", () => {
    let now = at("09:00");
    let last: VisitBaseline | null = null;
    const tracker = new VisitTracker({ load: () => last, save: (visit) => { last = visit; }, clear: () => {} }, { now: () => now });
    tracker.begin("local");
    tracker.setPresent(true);
    tracker.allowSaving();
    tracker.observe("aapl", { symbol: "AAPL", price: 200, currency: "USD", basis: "per-unit", venue: "NASDAQ", at: now });
    tracker.setPresent(false);
    const hour = 60 * 60_000;
    now += hour - 1;
    expect(tracker.resumeAfter("local", hour)).toBe(false);
    now++;
    expect(tracker.resumeAfter("other", hour)).toBe(false);
    expect(tracker.resumeAfter("local", hour)).toBe(true);
    expect(tracker.begin("local")?.observations.aapl?.price).toBe(200);
    expect(tracker.resumeAfter("local", hour)).toBe(false);
    tracker.stop();
  });

  test("a visit with no price saves when it was, and leaves the last visit's prices while one is still to compare with", () => {
    let now = at("14:00");
    const saved: VisitBaseline[] = [];
    const visit = (last: VisitBaseline | null, held: string[]) => {
      const tracker = new VisitTracker({ load: () => last, save: (baseline) => void saved.push(baseline), clear: () => {} }, { now: () => now });
      tracker.begin("local");
      tracker.retain(new Set(held));
      tracker.setPresent(true);
      tracker.allowSaving();
      return tracker;
    };
    const leave = (tracker: VisitTracker, clock: string) => {
      now = at(clock);
      tracker.setPresent(false);
      return saved.splice(0);
    };
    // Alerts and no priced row: the time alone, which is all the alerts and the reports since need.
    expect(leave(visit(null, []), "14:20")).toEqual([{ scope: "local", seenAt: at("14:20"), observations: {} }]);
    // The last visit priced a listing still held and this one has seen no price (offline): it stays, to compare with next time.
    const price = { symbol: "AAPL", price: 200, currency: "USD", basis: "per-unit", venue: "NASDAQ", at: at("09:00") };
    const last: VisitBaseline = { scope: "local", seenAt: at("09:00"), observations: { aapl: price } };
    const offline = visit(last, ["aapl"]);
    expect(leave(offline, "14:30")).toEqual([]);
    // With a price, as ever; and with that listing gone from the user's lists, nothing is left to keep.
    offline.setPresent(true);
    offline.observe("aapl", { ...price, price: 210, at: at("14:31") });
    expect(leave(offline, "14:40")).toEqual([{ scope: "local", seenAt: at("14:40"), observations: { aapl: { ...price, price: 210, at: at("14:31") } } }]);
    expect(leave(visit(last, []), "14:50")).toEqual([{ scope: "local", seenAt: at("14:50"), observations: {} }]);
  });

  test("the terminal row keeps Turn off, then the most chips, then Hide's key and the full lead, and cuts a lone chip of words to the room left", () => {
    const leads = ["Since your last visit, 09:30", "Since 09:30"] as const;
    const fit = (width: number, chips: number[], firstCut: number | null = 16) => fitTerminalStrip(width, leads, chips, { withKey: 8, bare: 4 }, 8, firstCut);
    expect(fit(120, [40])).toEqual({ lead: leads[0], hideKey: true, turnOff: true, chips: 1 });
    // Every chip before Hide's key and the full lead; the key stays where dropping it gains no chip.
    expect(fit(70, [12, 12, 12])).toEqual({ lead: leads[1], hideKey: false, turnOff: true, chips: 3 });
    expect(fit(66, [12, 12, 12])).toEqual({ lead: leads[1], hideKey: true, turnOff: true, chips: 2 });
    // No chip fits beside Turn off: it goes, and a chip that then fits whole is left whole.
    expect(fit(60, [32])).toEqual({ lead: leads[1], hideKey: false, turnOff: false, chips: 1 });
    expect(fit(100, [70], 4)).toEqual({ lead: leads[1], hideKey: false, turnOff: false, chips: 1 });
    // A long alert rule with no room whole takes the room there is, alone, down to its fewest cells; a move is never cut.
    expect(fit(60, [40, 12])).toEqual({ lead: leads[1], hideKey: false, turnOff: false, chips: 1, firstColumns: 39 });
    expect(fit(37, [40])).toEqual({ lead: leads[1], hideKey: false, turnOff: false, chips: 1, firstColumns: 16 });
    expect(fit(36, [40])).toEqual({ lead: leads[1], hideKey: false, turnOff: false, chips: 0 });
    expect(fit(60, [40], null)).toEqual({ lead: leads[1], hideKey: false, turnOff: false, chips: 0 });
  });
});

describe("closed-market move guard, regular-only close readings, AH timestamps, pasted lists, and history formatting", () => {
  test("closed-market move alerts do not fire on a prior closed session before arming and respect --session regular", () => {
    const fridayClose = Date.parse("2026-12-04T21:00:00Z");
    const fridayAh = Date.parse("2026-12-05T00:59:00Z");
    const mondayArmed = Date.parse("2026-12-07T00:40:00Z");
    setSystemTime(mondayArmed);
    const ypf = createTestQuote({
      symbol: "YPF",
      exchangeName: "NYSE",
      currency: "USD",
      marketState: "CLOSED",
      price: 33.80,
      regularClose: 33.25,
      regularChange: 0.77,
      regularChangePercent: 2.37,
      previousClose: 32.48,
      change: 1.32,
      changePercent: 4.05,
      postMarketPrice: 33.80,
      postMarketChange: 0.55,
      postMarketChangePercent: 1.65,
      changeSessionDate: "2026-12-04",
      regularCloseSessionDate: "2026-12-04",
      lastUpdated: fridayAh,
    });
    const active = alertQuote(ypf, "YPF");
    const extRule = { ...createAlert("YPF", "crosses", 3, "NYSE"), move: true, createdAt: mondayArmed, armedAt: mondayArmed };
    const closedResult = judgeMove(extRule, active, mondayArmed);
    expect(closedResult.fired).toBe(false);
    expect(closedResult.alert.status).toBe("active");

    const withReading = { ...extRule, ...moveQuoteFields(active, mondayArmed) };
    expect(moveNowText(withReading, mondayArmed)).toContain("from the closed session; armed for the next session");
    expect(moveNowText(withReading, mondayArmed)).not.toContain("goes off at the app's next check");

    // Same rule armed Friday before the close fires legitimately once Friday closes above threshold.
    const fridayRule = { ...extRule, createdAt: fridayClose - 3_600_000, armedAt: fridayClose - 3_600_000 };
    expect(judgeMove(fridayRule, active, fridayAh + 60_000).fired).toBe(true);

    // Regular-only rule reads the +2.37% regular close (not +4.05% AH) and records the settled regular close.
    const regularRule = { ...extRule, regularHoursOnly: true as const };
    const regJudged = judgeMove(regularRule, ypf, mondayArmed);
    expect(regJudged.fired).toBe(false);
    expect(regJudged.reading?.percent).toBeCloseTo(2.37, 2);

    const regularQuote = regularSessionAlertQuote(ypf)!;
    const regFields = displayOnlyQuoteAlertFields(regularQuote, mondayArmed);
    expect(regFields.lastCheckedPrice).toBeUndefined();
    expect(regFields.lastDisplayPrice).toBe(33.25);
    expect(regFields.lastQuoteSession).toBeUndefined();
    expect(regFields.lastQuoteClosed).toBe(true);
    expect(regFields.lastQuoteUpdatedAt).toBe(fridayClose);
  });

  test("regularSessionAlertQuote rejects untagged prints and display-only regular closes stay out of crossing baselines", () => {
    const mondayArmed = Date.parse("2026-12-07T00:40:00Z");
    const fridayClose = Date.parse("2026-12-04T21:00:00Z");
    const fridayAh = Date.parse("2026-12-05T00:59:00Z");
    setSystemTime(mondayArmed);

    // Untagged FX print lacks a verified regular close: regularSessionAlertQuote must return null
    // so regular-only `crosses 1650` keeps its baseline unset and does not fire on the first tagged print.
    const untaggedFx = createTestQuote({
      symbol: "USDARS=X",
      exchangeName: "CCY",
      currency: "ARS",
      instrumentType: "CURRENCY",
      price: 1650.10,
      marketState: undefined,
      lastUpdated: mondayArmed - 60_000,
    });
    expect(acceptsAlertSession({ regularHoursOnly: true }, untaggedFx)).toBe(false);
    expect(regularSessionAlertQuote(untaggedFx)).toBeNull();
    const fxCrosses = {
      ...createAlert("USDARS=X", "crosses", 1650),
      regularHoursOnly: true as const,
      createdAt: mondayArmed,
    };
    const firstTaggedFx = createTestQuote({
      symbol: "USDARS=X",
      exchangeName: "CCY",
      currency: "ARS",
      instrumentType: "CURRENCY",
      price: 1649.90,
      marketState: "REGULAR",
      lastUpdated: mondayArmed + 60_000,
    });
    expect(acceptsAlertSession(fxCrosses, firstTaggedFx)).toBe(true);
    expect(evaluateAlert(fxCrosses, firstTaggedFx.price)).toBe(false);
    const baselinedFx = { ...fxCrosses, ...quoteAlertFields(firstTaggedFx, mondayArmed + 60_000) };
    expect(baselinedFx.lastCheckedPrice).toBe(1649.90);
    expect(evaluateAlert(baselinedFx, 1650.20)).toBe(true);

    // Verified completed regular close populates display fields only, never the crossing baseline.
    const ypfClosed = createTestQuote({
      symbol: "YPF",
      exchangeName: "NYSE",
      currency: "USD",
      marketState: "CLOSED",
      price: 33.80,
      regularClose: 33.25,
      regularChange: 0.77,
      regularChangePercent: 2.37,
      previousClose: 32.48,
      postMarketPrice: 33.80,
      changeSessionDate: "2026-12-04",
      regularCloseSessionDate: "2026-12-04",
      lastUpdated: fridayAh,
    });
    const regularView = regularSessionAlertQuote(ypfClosed);
    expect(regularView?.price).toBe(33.25);
    const displayFields = displayOnlyQuoteAlertFields(regularView!, mondayArmed);
    const ypfCrosses = {
      ...createAlert("YPF", "crosses", 33.50, "NYSE"),
      regularHoursOnly: true as const,
      createdAt: mondayArmed,
      ...displayFields,
    };
    expect(ypfCrosses.lastCheckedPrice).toBeUndefined();
    expect(ypfCrosses.lastDisplayPrice).toBe(33.25);
    expect(ypfCrosses.lastQuoteUpdatedAt).toBe(fridayClose);
    expect(formatCurrentPrice(ypfCrosses, 14)).toBe("33.25");
    expect(alertReadingText(ypfCrosses)).toContain("33.25 USD (closed)");
    expect(evaluateAlert(ypfCrosses, 33.60)).toBe(false);
    expect(tickTrigger(ypfCrosses, {
      low: { price: 33.55 },
      high: { price: 33.70 },
      roseFromLow: true,
      fellFromHigh: false,
      last: 33.60,
    })).toBeNull();

    // First accepted regular print establishes the trigger baseline and clears lastDisplayPrice.
    const mondayRegular = createTestQuote({
      symbol: "YPF",
      exchangeName: "NYSE",
      currency: "USD",
      marketState: "REGULAR",
      price: 33.60,
      lastUpdated: Date.parse("2026-12-07T14:31:00Z"),
    });
    expect(printedBeforeLastCheck(ypfCrosses, mondayRegular)).toBe(false);
    const afterFirstRegular = { ...ypfCrosses, ...quoteAlertFields(mondayRegular, mondayRegular.lastUpdated) };
    expect(afterFirstRegular.lastCheckedPrice).toBe(33.60);
    expect(afterFirstRegular.lastDisplayPrice).toBeUndefined();
    expect(evaluateAlert(afterFirstRegular, 33.40)).toBe(true);
  });

  test("resolveAlertWorkflowPrice prefills exact numeric target separate from rounded display formatting", () => {
    const now = Date.parse("2026-12-07T15:00:00Z");
    setSystemTime(now);
    const eurUsd = createTestQuote({
      symbol: "EURUSD=X",
      exchangeName: "CCY",
      currency: "USD",
      instrumentType: "CURRENCY",
      price: 1.1270145,
      marketState: "REGULAR",
      lastUpdated: now,
    });
    const resolved = resolveAlertWorkflowPrice(eurUsd, { price: eurUsd.price }, false);
    expect(resolved.waiting).toBe(false);
    expect(resolved.targetPrice).toBe("1.1270145");
    expect(resolved.currentPriceText).toContain("1.12701 USD");
    // An Above alert saved with the prefilled target must not fire on the unchanged quote.
    expect(evaluateAlert(createAlert("EURUSD=X", "above", Number(resolved.targetPrice)), eurUsd.price)).toBe(false);

    // An untagged FX quote under regular-only waits rather than prefilling a non-regular print.
    const untaggedFx = createTestQuote({
      symbol: "USDARS=X",
      exchangeName: "CCY",
      currency: "ARS",
      instrumentType: "CURRENCY",
      price: 1650.10,
      marketState: undefined,
      lastUpdated: now,
    });
    const waitingFx = resolveAlertWorkflowPrice(untaggedFx, { price: untaggedFx.price }, true);
    expect(waitingFx.waiting).toBe(true);
    expect(waitingFx.targetPrice).toBe("");
    expect(waitingFx.currentPriceText).toBeNull();
  });

  test("extended-hours alert timestamps are labelled AH rather than close, and History formats prices and moves cleanly", () => {
    const fridayAh = Date.parse("2026-12-05T00:59:00Z");
    const ahAlert = {
      ...createAlert("YPF", "above", 34.5, "NYSE"),
      lastQuoteUpdatedAt: fridayAh,
      lastQuoteSession: "POST" as const,
      lastQuoteClosed: true as const,
    };
    expect(formatQuoteChecked(ahAlert)).toContain(" AH");
    expect(formatQuoteChecked(ahAlert)).not.toContain(" close");
    expect(quoteCheckedValue(ahAlert)).toContain(" AH");
    expect(quoteAsOfText(ahAlert)).toContain("after hours");
    expect(quoteAsOfText(ahAlert)).not.toContain("· closed");

    expect(formatAlertHistoryValue(1622.7529, "price", "ARS")).toBe("1,622.75 ARS");
    expect(formatAlertHistoryValue(1622.446, "price", "ARS")).toBe("1,622.45 ARS");
    expect(formatAlertHistoryValue(4.0493, "move", "%")).toBe("+4.05%");
    expect(formatAlertHistoryValue(-4.1734, "move", "%")).toBe("-4.17%");
    expect(formatAlertHistoryValue(1.33702, "price", "USD")).toBe("1.33702 USD");
    expect(FX_SESSIONS.map((option) => option.label)).toEqual([
      "FX trading week (includes untagged prints)",
      "FX regular prints only",
    ]);
  });

  test("parseMoveAddArgs accepts pasted comma/newline ticker lists while preserving terminal codes", () => {
    expect(parseMoveAddArgs(["GGAL:BYMA, YPF\nBMA:BYMA", "moves", "3%"], false)).toMatchObject({
      symbols: ["GGAL:BYMA", "YPF", "BMA:BYMA"],
      condition: "crosses",
      percent: 3,
    });
    expect(parseMoveAddArgs(["GGAL:BYMA,", "YPF,", "BMA:BYMA", "up", "3%"], false)).toMatchObject({
      symbols: ["GGAL:BYMA", "YPF", "BMA:BYMA"],
      condition: "above",
      percent: 3,
    });
    expect(parseMoveAddArgs(["7203 JP", "down", "2%"], false)).toMatchObject({
      symbols: ["7203 JP"],
      condition: "below",
      percent: 2,
    });
  });

  test("fired alert log keys and recorders stay isolated per signed-in account", () => {
    const resumeState = new Map<string, unknown>();
    const resume = {
      getState: <T,>(key: string) => (resumeState.get(key) as T | undefined) ?? null,
      setState: (key: string, value: unknown) => { resumeState.set(key, value); },
    };
    let currentUser: { id: string } | null = { id: "acct-a" };
    let changing = false;
    const auth = {
      getCurrentUser: () => currentUser,
      getConfirmedDisplayUser: () => (changing ? null : currentUser),
      isChangingSession: () => changing,
    };
    const record = createFiredAlertRecorder(resume, () => {}, () => currentFiredLogKey(auth));
    const entry = (symbol: string): FiredAlertInput => ({
      kind: "price",
      ruleId: `rule-${symbol}`,
      rule: `${symbol} above 100`,
      firedAt: 1_700_000_000_000,
      value: 101,
      unit: "USD",
      quoteAt: null,
      source: "real-time",
      symbol,
    });

    // Account A records an alert.
    record(entry("NVDA"));
    expect(readFiredAlerts(resume.getState(firedLogStateKey("acct-a")))).toHaveLength(1);

    // Mid-transition writes nothing and exposes no key.
    changing = true;
    expect(currentFiredLogKey(auth)).toBeNull();
    record(entry("TSLA"));
    expect(resumeState.size).toBe(1);

    // Account B sees an empty log and writes only to B's bucket.
    changing = false;
    currentUser = { id: "acct-b" };
    expect(readFiredAlerts(resume.getState(firedLogStateKey("acct-b")))).toEqual([]);
    const runtime = {
      getResumeState: (_pluginId: string, key: string) => resumeState.get(key) ?? null,
      setResumeState: (_pluginId: string, key: string, value: unknown) => { resumeState.set(key, value); },
    };
    recordFiredAlertFor(runtime, [entry("AAPL")], () => {}, undefined, currentFiredLogKey(auth));
    expect(readFiredAlerts(resume.getState(firedLogStateKey("acct-b"))).map((item) => item.symbol)).toEqual(["AAPL"]);
    expect(readFiredAlerts(resume.getState(firedLogStateKey("acct-a"))).map((item) => item.symbol)).toEqual(["NVDA"]);

    // Signed out has its own separate bucket.
    currentUser = null;
    expect(currentFiredLogKey(auth)).toBe(firedLogStateKey(null));
    expect(readFiredAlerts(resume.getState(firedLogStateKey(null)))).toEqual([]);
  });

  test("event alert wizard fields allow negative input only on signed thresholds", () => {
    const { fields } = normalizeWizardFields(researchWizardFields);
    const allowsNegative = (id: string) => {
      const field = fields.find((entry) => entry.id === id);
      return field?.type === "number" ? field.allowNegative === true : false;
    };
    expect(allowsNegative("perps_threshold:threshold")).toBe(true);
    expect(allowsNegative("iv_level:threshold")).toBe(true);
    expect(allowsNegative("earnings_date:leadDays")).toBe(false);
    expect(allowsNegative("options_flow:threshold")).toBe(false);
    expect(allowsNegative("iv_spike:threshold")).toBe(false);

    const perps = createResearchAlert("perps_threshold", {
      "perps_threshold:marketId": "hyperliquid:default:BTC",
      "perps_threshold:metric": "funding8h",
      "perps_threshold:direction": "below",
      "perps_threshold:threshold": "-0.05",
    });
    expect(readResearchRule("perps_threshold", perps.value)?.threshold).toBeCloseTo(-0.0005, 8);

    const rr = createResearchAlert("iv_level", {
      "iv_level:symbol": "AAPL",
      "iv_level:exchange": "US",
      "iv_level:metric": "rr",
      "iv_level:direction": "below",
      "iv_level:threshold": "-4.5",
    });
    expect(readResearchRule("iv_level", rr.value)?.threshold).toBe(-4.5);
  });
});

describe("price and move checks across restarts", () => {
  async function profile(run: (app: {
    start: (answer: (symbol: string, exchange: string) => Quote) => Promise<PluginRegistry>;
    saved: Map<string, unknown>;
    fires: string[];
  }) => Promise<void>) {
    const db = new AppPersistence(":memory:");
    const saved = new Map<string, unknown>();
    const fires: string[] = [];
    let registry: PluginRegistry | undefined;
    const start = async (answer: (symbol: string, exchange: string) => Quote) => {
      registry?.destroy();
      const provider = createTestDataProvider({
        getQuote: async (symbol, exchange) => answer(symbol, exchange ?? ""),
        getQuotesBatch: async (targets) => targets.map(target => ({ target, quote: answer(target.symbol, target.exchange ?? "") })),
      });
      registry = new PluginRegistry(provider, new TickerRepository(db.tickers), db);
      registry.bindHost({
        getConfig: () => createDefaultConfig("/tmp/alerts-test"),
        getPluginConfigValue: <T,>(_id: string, name: string) => (saved.get(name) as T | undefined) ?? null,
        setPluginConfigValue: async (_id, name, value) => { saved.set(name, value); },
        notify: request => { if (request.refId) fires.push(request.refId); },
      });
      await registry.register(alertsPlugin);
      // The first poll starts in setup and the fake provider resolves in microtasks.
      await Bun.sleep(0);
      return registry;
    };
    try { await run({ start, saved, fires }); }
    finally { registry?.destroy(); db.close(); }
  }

  test.each([
    ["OPTIONS", "absent", undefined], ["OPTIONS", "true", true],
    ["ARCA", "absent", undefined], ["ARCA", "true", true],
  ] as const)("a poll accepts a verified SPY option close on %s (stale %s)", async (exchange, _flag, stale) => {
    const printed = Date.parse("2026-12-04T21:15:00Z");
    setSystemTime(printed + 60_000);
    const quote = createTestQuote({
      symbol: "SPY261218C00600000", exchangeName: exchange, instrumentType: "OPTION", price: 12.5,
      marketState: "CLOSED", lastUpdated: printed, bidAskTime: printed, stale,
    });
    expect(isCurrentAlertQuote(quote)).toBe(true);
    const polled = await resolveAlertQuote({ getQuote: async () => quote }, quote.symbol, exchange);
    expect(polled.price).toBe(12.5);
  });

  test.each(["ARCA", "OPR"])("polling rejects a saved option close on %s regardless of its stale flag", async exchange => {
    const printed = Date.parse("2026-12-04T21:15:00Z");
    setSystemTime(printed + 60_000);
    for (const stale of [true, undefined]) {
      const saved = quoteServedFromSavedCopy(createTestQuote({
        symbol: "SPY261218C00600000", exchangeName: exchange, instrumentType: "OPTION", price: 12.5,
        marketState: "CLOSED", lastUpdated: printed, bidAskTime: printed, stale,
      }), printed);
      expect(isCurrentAlertQuote(saved)).toBe(false);
      await expect(resolveAlertQuote({ getQuote: async () => saved }, saved.symbol, exchange)).rejects.toThrow(/stale/);
    }
  });

  test.each(["single", "move batch"])("a %s poll keeps the previous reading when a saved equity price crosses the level", route =>
    profile(async ({ start, saved, fires }) => {
      const first = Date.parse("2026-12-04T16:00:00Z");
      setSystemTime(first);
      const levels = (["above", "crosses"] as const).map(condition => createAlert("AAPL", condition, 200, "NASDAQ"));
      saved.set(ALERTS_KEY, serializeAlerts(levels));
      const move = { ...createAlert("AAPL", "above", 3, "NASDAQ"), move: true };
      const check = (app: PluginRegistry) => readMoveChecks(app.getResumeState(ALERTS_PLUGIN_ID, MOVE_CHECKS_KEY))[move.id];
      // A move rule puts all checks for this listing on the batch route.
      if (route === "move batch") saved.set(MOVE_ALERTS_KEY, serializeAlerts([move]));
      const initial = createTestQuote({
        symbol: "AAPL", exchangeName: "NASDAQ", marketState: "REGULAR", price: 190,
        previousClose: 200, change: -10, changePercent: -5, changeSessionDate: "2026-12-04", lastUpdated: first,
      });
      const baseline = await start(() => initial);
      if (route === "move batch") expect(check(baseline)).toMatchObject({ percent: -5, quoteAt: first });
      const crossing = { ...initial, price: 210, change: 10, changePercent: 5, lastUpdated: first + 60_000 };
      setSystemTime(first + 90_000);
      const rejected = await start(() => quoteServedFromSavedCopy(crossing, crossing.lastUpdated));
      expect(fires).toEqual([]);
      for (const rule of deserializeAlerts(saved.get(ALERTS_KEY))) {
        expect(rule).toMatchObject({ status: "active", lastCheckedPrice: 190, lastQuoteUpdatedAt: first,
          lastCheckError: expect.stringContaining("stale") });
      }
      if (route === "move batch") expect(check(rejected)).toMatchObject({ percent: -5, quoteAt: first, error: expect.stringContaining("stale") });
      const accepted = await start(() => crossing);
      expect(fires).toHaveLength(route === "move batch" ? 3 : 2);
      for (const rule of deserializeAlerts(saved.get(ALERTS_KEY))) {
        expect(rule).toMatchObject({ status: "triggered", lastCheckedPrice: 210, lastQuoteUpdatedAt: crossing.lastUpdated });
      }
      if (route === "move batch") expect(check(accepted)).toMatchObject({ percent: 5, quoteAt: crossing.lastUpdated, fired: true });
    }));

  const pollTime = Date.parse("2026-12-04T21:06:00Z");
  const execution = Date.parse("2026-12-04T20:59:00Z");
  const regularBook = createTestQuote({
    symbol: "IBM", exchangeName: "NYSE", marketState: "CLOSED", price: 210, change: 10, changePercent: 5,
    lastUpdated: execution, bidAskTime: execution, changeSessionDate: "2026-12-04",
  });
  const closingBook = { ...regularBook, bidAskTime: Date.parse("2026-12-04T21:00:00Z") };
  const withdrawnBook = { ...regularBook, bidAskTime: Date.parse("2026-12-04T21:05:00Z") };

  test.each([
    ["single", "regular", regularBook],
    ["single", "closing bell", closingBook],
    ["move batch", "regular", regularBook],
    ["move batch", "closing bell", closingBook],
  ] as const)("a %s poll ignores a withdrawn book and accepts the %s book after close", (route, _time, book) =>
    profile(async ({ start, saved, fires }) => {
      setSystemTime(execution - 60_000);
      const levels = (["above", "crosses"] as const).map(condition => ({
        ...createAlert("IBM", condition, 205, "NYSE"), lastCheckedPrice: 200, lastQuoteCurrency: "USD",
      }));
      saved.set(ALERTS_KEY, serializeAlerts(levels));
      // A move on the same listing supplies the quote for all three rules.
      const move = { ...createAlert("IBM", "above", 3, "NYSE"), move: true };
      const check = (app: PluginRegistry) => readMoveChecks(app.getResumeState(ALERTS_PLUGIN_ID, MOVE_CHECKS_KEY))[move.id];
      if (route === "move batch") saved.set(MOVE_ALERTS_KEY, serializeAlerts([move]));
      setSystemTime(pollTime);
      const rejected = await start(() => withdrawnBook);
      expect(fires).toEqual([]);
      if (route === "move batch") {
        expect(check(rejected)?.error).toContain("stale");
        expect(check(rejected)?.percent).toBeUndefined();
      }
      for (const rule of deserializeAlerts(saved.get(ALERTS_KEY))) {
        expect(rule).toMatchObject({ status: "active", lastCheckedPrice: 200, lastCheckError: expect.stringContaining("stale") });
      }
      const accepted = await start(() => book);
      if (route === "move batch") expect(check(accepted)?.percent).toBe(5);
      expect(fires).toHaveLength(route === "move batch" ? 3 : 2);
      for (const rule of deserializeAlerts(saved.get(ALERTS_KEY))) {
        expect(rule).toMatchObject({ status: "triggered", lastCheckedPrice: 210 });
      }
    }));

  test.each(["2026-12-04T21:00:00Z", "2026-11-27T18:00:00Z"])(
    "the regular book includes the closing bell at %s and ends immediately afterwards", stamp => {
      const bell = Date.parse(stamp);
      setSystemTime(bell + 6 * 60_000);
      const book = { ...regularBook, lastUpdated: bell - 60_000, bidAskTime: bell, changeSessionDate: stamp.slice(0, 10) };
      expect(alertQuote(book, "IBM").price).toBe(210);
      expect(() => alertQuote({ ...book, bidAskTime: bell + 1 }, "IBM")).toThrow("stale");
    });

  const savedBook = quoteServedFromSavedCopy(regularBook, execution);
  const unavailableBooks = [
    ["saved", savedBook],
    ["withdrawn", withdrawnBook],
    ["stale", { ...regularBook, stale: true }],
    ["prior session", { ...regularBook, lastUpdated: execution - 86_400_000 }],
  ] as const;

  test.each(unavailableBooks)("a %s cached quote cannot prefill an alert target", (_kind, cached) => {
    setSystemTime(pollTime);
    expect(resolveAlertWorkflowPrice(cached, { price: cached.price }, false)).toMatchObject({
      targetPrice: "", currentPriceText: null,
    });
    expect(resolveAlertWorkflowPrice(regularBook, { price: regularBook.price }, false).targetPrice).toBe("210");
  });

  test.each(unavailableBooks)("a %s cached quote cannot reverse a chart level", (_kind, cached) => {
    setSystemTime(pollTime);
    const chart = { target: { symbol: "IBM", exchange: "NYSE" }, unit: "USD", lastPrice: 200 };
    const result = addChartLevelAlert("[]", chart, 205, [cached]);
    if ("error" in result) throw new Error(result.error);
    const saved = deserializeAlerts(result.json)[0]!;
    expect(saved).toMatchObject({ condition: "above", exchange: "NYSE", listingCurrency: "USD" });
    expect(evaluateAlert(saved, 200)).toBe(false);
    expect(evaluateAlert(saved, 210)).toBe(true);
    expect(addChartLevelAlert("[]", { ...chart, lastPrice: null }, 205, [cached])).toMatchObject({
      alert: { condition: "crosses" },
    });
    expect(addChartLevelAlert("[]", chart, 205, [cached, regularBook])).toMatchObject({
      alert: { condition: "below" },
    });
  });

  test.each(unavailableBooks)("SA refuses a %s quote after close", (_kind, quote) =>
    profile(async ({ start, saved }) => {
      setSystemTime(pollTime);
      const app = await start(() => quote);
      await expect(app.commands.get("set-alert")!.execute({ shortcut: "IBM:NYSE crosses 205" })).rejects.toThrow("stale");
      expect(deserializeAlerts(saved.get(ALERTS_KEY))).toEqual([]);
    }));

  test.each([["crosses", "205", 210], ["up", "3%", 5]] as const)(
    "alerts add %s skips saved and withdrawn quotes and reads the regular book after close", async (condition, target, expected) => {
      const add = async (quote: Quote, start = pollTime): Promise<AlertRule> => {
        setSystemTime(start);
        const { context, printed } = createTestCliContext({
          config: createDefaultConfig("/tmp/alerts-test"),
          dataProvider: createTestDataProvider({ getQuote: async () => {
            setSystemTime(pollTime);
            return quote;
          } }),
        }, { dryRun: true });
        await alertsCliCommand.execute(["add", "IBM:NYSE", condition, target], context);
        return printed[0]!.result.data.alert;
      };
      for (const quote of [savedBook, withdrawnBook]) {
        const waiting = await add(quote);
        expect(waiting.lastCheckedPrice).toBeUndefined();
        expect(waiting.lastCheckedAt).toBeUndefined();
        expect(waiting.lastMoveBasis).toBeUndefined();
      }
      expect((await add(regularBook)).lastCheckedPrice).toBe(expected);
      // The book can change while the listing lookup is in flight.
      expect((await add(withdrawnBook, withdrawnBook.bidAskTime - 10_000)).lastCheckedPrice).toBeUndefined();
    });

  test("a withdrawn book is judged at the supplied check time for streams and move adds", () => {
    const quote = { ...withdrawnBook, delivery: "stream" as const, receivedAt: pollTime };
    const move = planMoveAlerts({ kind: "move", symbols: ["IBM"], condition: "above", percent: 3 },
      [{ input: "IBM", listing: { symbol: "IBM", exchange: "NYSE" }, quote }], [], pollTime);
    expect(move.added).toHaveLength(1);
    expect(move.added[0]!.lastCheckedPrice).toBeUndefined();
    expect(streamedAlertQuote(quote, pollTime)).toBeNull();
    expect(streamTickFreshness(quote, pollTime)).toBeNull();
  });

  test.each([
    ["000001:SSE", "SZSE", "active", undefined],
    ["000001:SSE", "SZSE", "triggered", undefined],
    ["000001.SS", "SZSE", "triggered", "SZSE"],
    ["000001:SSE", "SSE", "triggered", "SZSE"],
  ] as const)("a cold restart restores %s after a venue conflict (saved exchange %s, %s)", (symbol, exchange, status, lastQuoteExchange) =>
    profile(async ({ start, saved, fires }) => {
      setSystemTime(Date.parse("2026-12-04T02:00:00Z"));
      const rule = { ...createAlert(symbol, "above", 3400, exchange), status,
        triggeredAt: status === "triggered" ? Date.now() : undefined, lastCheckedPrice: 3550, lastQuoteExchange };
      saved.set(ALERTS_KEY, serializeAlerts([rule]));
      const wrong = createTestQuote({ symbol: "000001", exchangeName: "SZSE", currency: "CNY", price: 3550, marketState: "REGULAR" });
      const requests: string[] = [];
      await start((_symbol, exchange) => { requests.push(exchange); return wrong; });
      expect(fires).toEqual([]);
      expect(requests).toEqual(["SSE"]);
      expect(alertVenue(rule)).toBe("SSE");
      expect(alertInstrument(rule).exchange).toBe("SSE");
      expect(alertQuoteError(rule, wrong)).toContain("SZSE");
      const crossing = { ...rule, condition: "crosses" as const, lastCheckedPrice: 3200 };
      const [repaired] = deserializeAlerts(serializeAlerts([crossing]));
      expect(repaired?.exchange).toBe("SSE");
      expect(evaluateAlert(repaired!, 3550)).toBe(false);
      const restored = deserializeAlerts(saved.get(ALERTS_KEY))[0]!;
      expect(restored).toMatchObject({ exchange: "SSE", status: "active" });
      expect(restored.triggeredAt).toBeUndefined();
      expect(restored.lastQuoteExchange).toBeUndefined();
      expect(restored.lastCheckedPrice).toBeUndefined();
      await start(() => ({ ...wrong, exchangeName: "SSE" }));
      expect(fires).toEqual([`price:${rule.id}`]);
      await start((_symbol, exchange) => { requests.push(exchange); return wrong; });
      expect(requests).toEqual(["SSE"]);
      expect(deserializeAlerts(saved.get(ALERTS_KEY))[0]?.status).toBe("triggered");
      expect(fires).toHaveLength(1);
    }));

  test("a trigger in the wrong currency is discarded without changing the arming", () => {
    const rule = { ...createAlert("VOD", "above", 0.8, "LSE"), listingCurrency: "GBP", armedAt: Date.now() };
    const fired = { ...rule, status: "triggered" as const, triggeredAt: Date.now(), lastCheckedPrice: 1, lastQuoteCurrency: "USD" };
    expect(deserializeAlerts(serializeAlerts([fired]))).toEqual([rule]);
  });

  test("SA keeps Shanghai on the first poll, including a closed regular-hours rule and an older saved rule", () =>
    profile(async ({ start, saved, fires }) => {
      const shanghai = createTestQuote({ symbol: "000001", exchangeName: "SSE", price: 3200, currency: "CNY", marketState: "CLOSED" });
      const app = await start(symbol => symbol === "AAPL" ? createTestQuote({ exchangeName: "NASDAQ" }) : shanghai);
      const add = app.commands.get("set-alert")!;
      await add.execute({ shortcut: "000001:SSE above 3400" });
      await add.execute({ symbol: "000001:SSE", condition: "above", price: "3400", "price:session": "regular" });
      await add.execute({ shortcut: "AAPL above 110" });
      const rules = deserializeAlerts(saved.get(ALERTS_KEY));
      expect(rules.map(rule => rule.exchange)).toEqual(["SSE", "SSE", "NASDAQ"]);
      const legacy = { ...rules[0]!, exchange: undefined, listingCurrency: undefined };
      saved.set(ALERTS_KEY, serializeAlerts([legacy]));
      const requests: string[][] = [];
      await start((symbol, exchange) => {
        requests.push([symbol, exchange]);
        return exchange === "SSE" ? shanghai : { ...shanghai, exchangeName: "SZSE", price: 3550 };
      });
      expect(requests).toEqual([["000001", "SSE"]]);
      await start(() => ({ ...shanghai, exchangeName: "SZSE", price: 3550 }));
      expect(deserializeAlerts(saved.get(ALERTS_KEY))[0]).toMatchObject({
        status: "active", lastQuoteExchange: "SSE", lastCheckedPrice: 3200, lastCheckError: expect.stringContaining("SZSE"),
      });
      expect(fires).toEqual([]);
    }));

  test("an exact-venue provider miss retains the original answer for a US transfer but rejects another listing", () =>
    profile(async ({ start, saved, fires }) => {
      const rule = { ...createAlert("AAPL:NASDAQ", "above", 500, "NASDAQ"), lastCheckedPrice: 388, lastQuoteCurrency: "USD" };
      saved.set(ALERTS_KEY, serializeAlerts([rule]));
      const routed = (venue: string) => start((symbol, exchange) => {
        expect([symbol, exchange]).toEqual(["AAPL", "NASDAQ"]);
        const note = {};
        const quote = createTestQuote({ symbol, exchangeName: venue, price: 612, currency: "USD" });
        noteProviderMiss(note, new OtherListingMiss("other listing", quote));
        throw noProviderError("No quote provider available for AAPL", note, symbol);
      });
      await routed("LSE");
      expect(deserializeAlerts(saved.get(ALERTS_KEY))[0]).toMatchObject({
        status: "active", lastCheckedPrice: 388, lastCheckError: "Wrong venue: LSE",
      });
      await routed("NYSE");
      expect(fires).toHaveLength(1);
    }));

  test("SA adds a verified USD level beside the same numeric GBP chart level", () =>
    profile(async ({ start, saved }) => {
      const sterling = { ...createAlert("VOD", "above", 0.8), listingCurrency: "GBP" };
      saved.set(ALERTS_KEY, serializeAlerts([sterling]));
      const app = await start(() => createTestQuote({ symbol: "VOD", exchangeName: "NASDAQ", currency: "USD", price: 0.7 }));
      await app.commands.get("set-alert")!.execute({ shortcut: "VOD:NASDAQ above 0.8" });
      expect(deserializeAlerts(saved.get(ALERTS_KEY)).map(rule => rule.listingCurrency)).toEqual(["GBP", "USD"]);
    }));

  // A number is a loaded price and an array is a frame of Shanghai prints.
  // A venue is a surviving sibling followed by a rejected older print.
  test.each([
    ["following", "SZSE", 3510, "triggered", 3510],
    ["following", 3500, "SSE", "triggered", 3500],
    ["new arming", "SSE", 3510, "active", 3510],
    ["new arming", 3300, "SSE", "triggered", 3490],
    ["new arming", [3300], 3510, "triggered", 3510],
    ["new arming", [3500, 3300], 3510, "triggered", 3510],
    ["following", [3500], "SZSE", "triggered", 3500],
    ["following", "SZSE", [3510], "triggered", 3510],
    ["following", [3500], "SSE", "triggered", 3500],
    ["following", "SSE", [3510], "triggered", 3490],
    ["new arming", [3500], "SZSE", "active", 3500],
    ["new arming", "SSE", [3300], "triggered", 3300],
    ["new arming", [3500, 3300], "SZSE", "active", 3300],
    ["new arming", [3500, 3300], "SSE", "triggered", 3490],
    ["new arming", [3500], "SSE", "active", 3490],
    ["new arming", "SSE", "SSE", "active", 3490],
  ] as const)("two frames before one notification: %s, %j then %j", (arming, first, second, status, expected) =>
    profile(async ({ start, saved, fires }) => {
      const instrument = { symbol: "000001", exchange: "SSE" };
      const rule = createAlert(instrument.symbol, arming === "new arming" ? "crosses" : "above", 3400, instrument.exchange);
      saved.set(ALERTS_KEY, serializeAlerts([rule]));
      // The snapshot precedes rearming. Both frames print after it.
      const now = Date.now() + 3000;
      const tick = (exchangeName: string, price: number, age: number) => createTestQuote({
        symbol: instrument.symbol, exchangeName, currency: "CNY", price, lastUpdated: now - age,
        delivery: "stream", marketState: "REGULAR", dataSource: "live",
      });
      const clock = createManualFrameDriver(100);
      const frames = new DataFrameScheduler(clock.driver);
      const request = frames.request.bind(frames);
      const notifications = new Set<() => void>();
      frames.request = (task, options) => {
        if (options?.phase === "notify") notifications.add(task);
        else request(task, options);
      };
      const drain = () => {
        const pending = [...notifications];
        notifications.clear();
        for (const task of pending) task();
      };
      let loaded!: Quote;
      let emit!: (quote: Quote) => void;
      const coordinator = new MarketDataCoordinator(createTestDataProvider({
        getQuote: async () => loaded,
        subscribeQuotes: ([target], onQuote) => {
          emit = quote => onQuote(target!, quote);
          return () => {};
        },
      }), { frames });
      setSharedMarketDataCoordinator(coordinator);
      try {
        const snapshot = tick("SSE", 3200, 3000);
        const financials = createTestFinancials({ quote: snapshot, profile: { sector: "Finance" } });
        coordinator.primeCachedFinancials([{ instrument, financials }]);
        await start(() => snapshot);
        const frame = (...quotes: Quote[]) => {
          quotes.forEach(emit);
          clock.advance(2500);
        };
        frame(snapshot);
        drain();
        if (arming === "new arming") saved.set(ALERTS_KEY, serializeAlerts([rearmAlert(rule)]));
        setSystemTime(now);
        const apply = async (input: number | readonly number[] | "SSE" | "SZSE", age: number) => {
          if (typeof input === "number") {
            loaded = { ...tick("SSE", input, age), receivedAt: now };
            await coordinator.loadQuote(instrument, { forceRefresh: true });
          } else if (typeof input === "string") {
            frame(tick(input, input === "SSE" ? 3490 : 11, age), tick(input === "SSE" ? "SZSE" : "SSE", 3100, 4000));
          } else {
            frame(...input.map((price, i) => tick("SSE", price, age + (input.length - i - 1) * 500)));
          }
        };
        await apply(first, 1000);
        await apply(second, 0);
        expect(fires).toHaveLength(0);
        const stored = typeof second !== "string" ? second : typeof first !== "string" ? first : 3200;
        expect(coordinator.getQuoteEntry(instrument).data?.price).toBe(typeof stored === "number" ? stored : stored.at(-1));
        drain();
        const result = deserializeAlerts(saved.get(ALERTS_KEY))[0]!;
        expect(result.status).toBe(status);
        expect(result.lastCheckedPrice).toBe(expected);
        if (expected != null) expect(result.lastQuoteExchange).toBe("SSE");
        expect(fires).toHaveLength(status === "triggered" ? 1 : 0);
      } finally {
        setSharedMarketDataCoordinator(null);
        coordinator.destroy();
      }
    }));

  test("a retained final print cannot hide a Shanghai crossing earlier in the frame", () =>
    profile(async ({ start, saved, fires }) => {
      const instrument = { symbol: "000001", exchange: "SSE" };
      const rule = { ...createAlert(instrument.symbol, "crosses", 3400, instrument.exchange), lastCheckedPrice: 3200 };
      saved.set(ALERTS_KEY, serializeAlerts([rule]));
      const now = Date.now();
      const tick = (exchangeName: string, price: number, age: number) => createTestQuote({
        symbol: instrument.symbol, exchangeName, currency: "CNY", price, lastUpdated: now - age,
        delivery: "stream", marketState: "REGULAR", dataSource: "live",
      });
      const clock = createManualFrameDriver(100);
      let emit!: (quote: Quote) => void;
      const provider = createTestDataProvider({
        subscribeQuotes: ([target], onQuote) => {
          emit = quote => onQuote(target!, quote);
          return () => {};
        },
      });
      const coordinator = new MarketDataCoordinator(provider, { frames: new DataFrameScheduler(clock.driver) });
      setSharedMarketDataCoordinator(coordinator);
      try {
        const snapshot = tick("SSE", 3200, 1000);
        const financials = createTestFinancials({ quote: snapshot, profile: { sector: "Finance" } });
        coordinator.primeCachedFinancials([{ instrument, financials }]);
        await start(() => snapshot);
        emit(snapshot);
        clock.advance(2500);
        expect(fires).toHaveLength(0);
        emit(tick("SSE", 3500, 0));
        emit(tick("SZSE", 3100, 2000));
        clock.advance(2500);
        expect(fires).toHaveLength(1);
        expect(deserializeAlerts(saved.get(ALERTS_KEY))[0]).toMatchObject({
          status: "triggered", lastQuoteExchange: "SSE", lastCheckedPrice: 3500,
        });
      } finally {
        setSharedMarketDataCoordinator(null);
        coordinator.destroy();
      }
    }));

  type FrameTransport = "coordinator" | "desktop" | { wire: unknown; carry?: boolean; snapshot?: Quote };

  function emitFrame(
    rule: AlertRule, transport: FrameTransport, emit: (quote: Quote, ticks?: StreamTickRange) => void,
    quotes: readonly Quote[], delay?: "dispatch" | "application",
  ) {
    if (typeof transport === "object") {
      const [first, last, ...tail] = quotes;
      if (!last) return emit(first!);
      emit(last, readStreamTickRange(JSON.parse(JSON.stringify(transport.wire)), last));
      for (const quote of tail) emit(quote, transport.carry ? foldStreamTick(null, quote)! : undefined);
    } else if (transport === "desktop") {
      const batch = new QuoteEventBatcher(message => {
        const { events } = unpackQuoteEvents(JSON.parse(JSON.stringify(message)));
        for (const { quote, ticks } of events as { quote: Quote; ticks?: unknown }[]) {
          emit(quote, readStreamTickRange(ticks, quote));
        }
      });
      for (const quote of quotes) batch.push({ target: rule, quote });
      if (delay === "dispatch") setSystemTime(Date.now() + 2_000);
      batch.flush();
    } else {
      for (const quote of quotes) emit(quote);
    }
  }

  function watchLevel(
    rule: AlertRule,
    check: (
      frame: (...quotes: Quote[]) => AlertRule, fires: string[], stored: () => Quote | null, replace: (next: AlertRule) => void,
    ) => void,
    transport: FrameTransport = "coordinator",
    delay?: "dispatch" | "application",
  ) {
    const key = rule.move ? MOVE_ALERTS_KEY : ALERTS_KEY;
    return profile(async ({ start, saved, fires }) => {
      const clock = createManualFrameDriver(100);
      let emit!: (quote: Quote, ticks?: StreamTickRange) => void;
      const coordinator = new MarketDataCoordinator(createTestDataProvider({
        subscribeQuotes: ([target], onQuote) => {
          emit = (quote, ticks) => onQuote(target!, quote, ticks);
          return () => {};
        },
      }), { frames: new DataFrameScheduler(clock.driver) });
      setSharedMarketDataCoordinator(coordinator);
      try {
        saved.set(key, serializeAlerts([rule]));
        const snapshot = typeof transport === "object" && transport.snapshot;
        if (snapshot) {
          const financials = createTestFinancials({ quote: snapshot, profile: { sector: "Technology" } });
          coordinator.primeCachedFinancials([{ instrument: rule, financials }]);
          await start(() => snapshot);
          expect(deserializeAlerts(saved.get(key))[0]?.lastCheckedPrice).toBe(alertQuote(snapshot, rule.symbol).price);
        } else {
          await start(() => { throw new Error("No initial quote"); });
          // Follow the rule with no cached price or previous check.
          saved.set(key, serializeAlerts([rule]));
        }
        check((...quotes) => {
          emitFrame(rule, transport, emit, quotes, delay);
          if (delay === "application") setSystemTime(Date.now() + 2_000);
          clock.advance(2500);
          return deserializeAlerts(saved.get(key))[0]!;
        }, fires, () => coordinator.getQuoteEntry(rule).data, next => saved.set(key, serializeAlerts([next])));
      } finally {
        setSharedMarketDataCoordinator(null);
        coordinator.destroy();
      }
    });
  }

  test.each([
    ["OR:EURONEXT", undefined, "EPA", "EUR"], ["OR:EURONEXT", "EURONEXT", "EPA", "EUR"],
    ["247540.KQ:KRX", "KRX", "KOSDAQ", "KRW"],
    ["247540:KRX", undefined, "KOSDAQ", "KRW"], ["^N225:TSE", "TSE", "JPX", "JPY"],
  ] as const)("a restart resolves %s (%s) from the verified %s reading", (symbol, exchange, board, currency) =>
    profile(async ({ start, saved, fires }) => {
      setSystemTime(Date.parse("2026-12-04T02:00:00Z"));
      const rule = { ...createAlert(symbol, "crosses", 100, exchange), lastCheckedPrice: 90,
        lastQuoteExchange: board, lastQuoteCurrency: currency };
      const triggered = { ...rule, id: "fired", status: "triggered" as const, triggeredAt: Date.now() };
      saved.set(ALERTS_KEY, serializeAlerts([rule, triggered]));
      const [active, fired] = deserializeAlerts(saved.get(ALERTS_KEY));
      expect(active?.lastCheckedPrice).toBe(90);
      expect(fired).toMatchObject({ status: "triggered", triggeredAt: Date.now(), lastQuoteExchange: board });
      expect(alertInstrument(active!).exchange).toBe(board);
      const fallback = symbol.includes(".KQ") ? "KOSDAQ" : "";
      expect(alertVenue({ ...rule, listingCurrency: "USD" })).toBe(fallback);
      expect(alertVenue({ ...rule, lastQuoteExchange: "LSE" })).toBe(fallback);
      const requests: string[] = [];
      await start((_, market) => {
        requests.push(market);
        return createTestQuote({ symbol, exchangeName: symbol.split(":")[1], listingExchangeName: board,
          currency, marketState: "REGULAR", price: 110, lastUpdated: Date.now() });
      });
      expect(requests).toEqual([board]);
      expect(fires).toEqual([`price:${rule.id}`]);
    }));

  test.each([
    ["OR:EURONEXT", "EPA", "EUR", "AMS"], ["247540:KRX", "KOSDAQ", "KRW", "KRX"],
  ] as const)("a restart keeps the saved venue of %s on %s", (symbol, exchange, currency, other) => {
    const rule = { ...createAlert(symbol, "crosses", 100, exchange), lastCheckedPrice: 90,
      lastQuoteExchange: exchange, lastQuoteCurrency: currency };
    const [saved] = deserializeAlerts(serializeAlerts([rule]));
    expect(saved).toMatchObject({ exchange, lastQuoteExchange: exchange, lastCheckedPrice: 90 });
    expect(alertInstrument(saved!).exchange).toBe(exchange);
    const quote = createTestQuote({ symbol: symbol.split(":")[0]!, exchangeName: exchange, currency });
    expect(alertQuoteError(saved!, quote)).toBeNull();
    expect(alertQuoteError(saved!, { ...quote, symbol })).toBeNull();
    expect(alertQuoteError(saved!, { ...quote, listingExchangeName: other, exchangeName: other })).toContain(other);
    const bad = { ...rule, exchange: "LSE", lastQuoteExchange: "LSE" };
    expect(deserializeAlerts(serializeAlerts([bad]))[0]?.lastCheckedPrice).toBeUndefined();
    expect(alertQuoteError(bad, { ...quote, exchangeName: "LSE" })).toContain("LSE");
  });

  test.each([
    ["1155.KL", "1155", "BURSAMY", "MYR"], ["PTT.BK", "PTT", "SET", "THB"], ["REP.MC", "REP", "MCE", "EUR"],
  ] as const)("a suffix-only restart requests %s on its own exchange", (symbol, bare, exchange, currency) =>
    profile(async ({ start, saved, fires }) => {
      setSystemTime(Date.parse("2026-12-04T03:00:00Z"));
      const rule = createAlert(symbol, "above", 100);
      saved.set(ALERTS_KEY, serializeAlerts([rule]));
      const quote = createTestQuote({ symbol: bare, exchangeName: exchange, currency, price: 110, marketState: "REGULAR" });
      const requests: string[] = [];
      await start((_, venue) => { requests.push(venue); return quote; });
      expect(requests).toEqual([exchange]);
      expect(fires).toEqual([`price:${rule.id}`]);
      expect(alertQuoteError({ symbol, exchange }, quote)).toBeNull();
      expect(alertQuoteError(rule, { ...quote, exchangeName: "LSE" })).toContain("LSE");
    }));

  test.each([
    ["XAU/USD", "COMMODITY", "EUR"], ["XAGG/USD", "COMMODITY", "EUR"],
    ["EGS3C251C013-USD", "EGX", "EGP"], ["EGS3C251C013.USD", "EGX", "EGP"], ["EGS3C251C013-USD.CA", "EGX", "EGP"],
  ] as const)("the explicit USD unit of %s guards levels, crossing baselines and moves", (symbol, exchange, wrong) =>
    profile(async ({ start, saved, fires }) => {
      setSystemTime(Date.parse("2026-12-04T10:00:00Z"));
      const level = createAlert(symbol, "above", 100, exchange);
      const crossing = createAlert(symbol, "crosses", 100, exchange);
      const move = { ...createAlert(symbol, "above", 5, exchange), move: true };
      saved.set(ALERTS_KEY, serializeAlerts([level, crossing]));
      saved.set(MOVE_ALERTS_KEY, serializeAlerts([move]));
      const quote = createTestQuote({ symbol, exchangeName: exchange, currency: wrong, price: 110, previousClose: 100,
        change: 10, changePercent: 10, changeSessionDate: "2026-12-04", marketState: "REGULAR", lastUpdated: Date.now() });
      await start(() => quote);
      expect(fires).toEqual([]);
      expect(deserializeAlerts(saved.get(ALERTS_KEY))[1]?.lastCheckedPrice).toBeUndefined();
      expect(alertQuoteError({ symbol: `${symbol}:${exchange}` }, quote)).toContain(wrong);
      await start(() => ({ ...quote, currency: "USD" }));
      expect(fires).toHaveLength(2);
      expect(deserializeAlerts(saved.get(ALERTS_KEY))[1]?.lastCheckedPrice).toBe(110);
    }));

  test.each(["BBCA:IDX", "BBCA.JK"])("a restart accepts Jakarta polls and streams for %s", async symbol => {
    setSystemTime(Date.parse("2026-12-04T03:00:00Z"));
    const rule = createAlert(symbol, "above", 8000);
    const quote = createTestQuote({ symbol: "BBCA", exchangeName: "JAKARTA", currency: "IDR", price: 8100,
      marketState: "REGULAR", lastUpdated: Date.now() });
    await profile(async ({ start, saved, fires }) => {
      saved.set(ALERTS_KEY, serializeAlerts([rule]));
      const requests: string[] = [];
      await start((_, exchange) => { requests.push(exchange); return quote; });
      expect(requests).toEqual(["JAKARTA"]);
      expect(fires).toEqual([`price:${rule.id}`]);
    });
    await watchLevel(rule, (frame, fires) => {
      const result = frame({ ...quote, delivery: "stream", dataSource: "live" });
      expect(result.lastQuoteExchange).toBe("JAKARTA");
      expect(fires).toEqual([`price:${rule.id}`]);
    });
  });

  test("a restart keeps a numeric Tokyo suffix even when the first quote says Toronto", () =>
    profile(async ({ start, saved, fires }) => {
      setSystemTime(Date.parse("2026-12-04T01:00:00Z"));
      const rule = createAlert("7203.T", "above", 3000);
      saved.set(ALERTS_KEY, serializeAlerts([rule]));
      const quote = createTestQuote({ symbol: rule.symbol, exchangeName: "TSX", currency: "CAD", price: 3100,
        marketState: "REGULAR", lastUpdated: Date.now() });
      await start(() => quote);
      expect(fires).toEqual([]);
      expect(deserializeAlerts(saved.get(ALERTS_KEY))[0]?.lastCheckedPrice).toBeUndefined();
      expect(alertVenue(rule)).toBe("JPX");
      expect(alertQuoteError({ symbol: "7203", exchange: "TSX" }, quote)).toContain("JPX");
      expect(alertQuoteError(rule, { ...quote, exchangeName: "JPX" })).toContain("CAD");
      await start(() => ({ ...quote, symbol: "7203", exchangeName: "JPX", currency: "JPY" }));
      expect(fires).toEqual([`price:${rule.id}`]);
    }));

  const thursday = Date.parse("2026-11-19T15:00:00Z");
  const apple = (price: number, lastUpdated = Date.now()) => createTestQuote({
    symbol: "AAPL", exchangeName: "NASDAQ", price, lastUpdated, delivery: "stream", dataSource: "live", marketState: "REGULAR",
  });

  const close = Date.parse("2026-11-20T21:00:00Z");
  const afterClose = () => ({ ...apple(191), marketState: "POST" as const, postMarketPrice: 192 });

  test.each([
    ["before", "untagged"], ["during", "untagged"], ["before", "CLOSED"], ["during", "CLOSED"],
  ] as const)("a regular-only rule still polls when a stream print arrives %s the request (%s)", (when, tag) =>
    profile(async ({ saved, start, fires }) => {
      setSystemTime(thursday);
      const marketState = tag === "untagged" ? undefined : tag;
      const rule = { ...createAlert("AAPL", "above", 200, "NASDAQ"), regularHoursOnly: true as const };
      saved.set(ALERTS_KEY, serializeAlerts([rule]));
      const coordinator = new MarketDataCoordinator(createTestDataProvider());
      setSharedMarketDataCoordinator(coordinator);
      const publish = () => {
        const quote = { ...apple(190), marketState, receivedAt: Date.now() };
        coordinator.primeCachedFinancials([{ instrument: rule, financials: createTestFinancials({ quote }) }]);
      };
      try {
        if (when === "before") publish();
        let requests = 0;
        await start(() => {
          requests++;
          if (when === "during") publish();
          return apple(210);
        });
        const live = streamedAlertQuote(coordinator.getQuoteEntry(rule).data);
        expect(live?.price).toBe(190);
        expect(live?.marketState).toBe(marketState);
        expect(requests).toBe(1);
        expect(fires).toHaveLength(1);
        expect(deserializeAlerts(saved.get(ALERTS_KEY))[0]).toMatchObject({ status: "triggered", lastCheckedPrice: 210 });
      } finally {
        setSharedMarketDataCoordinator(null);
        coordinator.destroy();
      }
    }));

  test.each([
    ["rejects an older crossing", 191, 210, 1000, false],
    ["accepts a newer crossing", 191, 210, 4000, true],
    ["judges a departure from the streamed level", 200, 191, 4000, true],
  ] as const)("a poll taking over from the stream %s", (_case, streamed, polled, offset, fired) =>
    profile(async ({ start, saved, fires }) => {
      setSystemTime(thursday);
      const rule = createAlert("AAPL", "crosses", 200, "NASDAQ");
      saved.set(ALERTS_KEY, serializeAlerts([rule]));
      const clock = createManualFrameDriver(100);
      let emit!: (quote: Quote) => void;
      const coordinator = new MarketDataCoordinator(createTestDataProvider({
        subscribeQuotes: ([target], onQuote) => {
          emit = quote => onQuote(target!, quote);
          return () => {};
        },
      }), { frames: new DataFrameScheduler(clock.driver) });
      setSharedMarketDataCoordinator(coordinator);
      const frame = (quote: Quote) => { emit(quote); clock.advance(2500); };
      try {
        await start(() => {
          // While the poll is in flight only the first stream check is persisted.
          frame(apple(190));
          setSystemTime(thursday + 2000);
          frame(apple(streamed));
          setSystemTime(thursday + 3000);
          frame({ ...apple(210), currency: "GBP" });
          setSystemTime(thursday + 4000);
          return apple(polled, thursday + offset);
        });
        expect(fires).toHaveLength(fired ? 1 : 0);
        expect(deserializeAlerts(saved.get(ALERTS_KEY))[0]).toMatchObject({
          lastCheckedPrice: fired ? polled : 190, lastQuoteUpdatedAt: fired ? thursday + offset : thursday,
        });
        if (!fired) {
          frame(apple(210));
          expect(fires).toEqual([`price:${rule.id}`]);
        }
      } finally {
        setSharedMarketDataCoordinator(null);
        coordinator.destroy();
      }
    }));

  test("a poll rechecks an early move batch and its price rules after another lookup crosses the bell", () =>
    profile(async ({ start, saved, fires }) => {
      setSystemTime(close - 3000);
      const rule = { ...createAlert("AAPL", "above", 200), regularHoursOnly: true as const,
        lastCheckedPrice: 190, lastQuoteUpdatedAt: Date.now(), lastCheckedAt: Date.now() };
      const move = { ...createAlert("AAPL", "above", 5), move: true };
      saved.set(ALERTS_KEY, serializeAlerts([rule, createAlert("MSFT", "above", 500)]));
      saved.set(MOVE_ALERTS_KEY, serializeAlerts([move]));
      setSystemTime(close - 1000);
      const early = { ...apple(210), changePercent: 8, changeSessionDate: "2026-11-20" };
      expect(isCurrentAlertQuote(early)).toBe(true);
      // The move batch completes before the remaining single-price requests start.
      const app = await start(symbol => {
        if (symbol === "AAPL") return early;
        setSystemTime(close + 1000);
        return { ...afterClose(), symbol };
      });
      expect(isCurrentAlertQuote(early)).toBe(false);
      expect(fires).toEqual([]);
      const checked = deserializeAlerts(saved.get(ALERTS_KEY))[0]!;
      expect(checked).toMatchObject({ status: "active", lastCheckedPrice: 190, lastQuoteUpdatedAt: close - 3000,
        lastCheckError: expect.stringContaining("stale") });
      expect(checked.exchange).toBeUndefined();
      expect(checked.listingCurrency).toBeUndefined();
      const reading = readMoveChecks(app.getResumeState(ALERTS_PLUGIN_ID, MOVE_CHECKS_KEY))[move.id];
      expect(reading?.error).toContain("stale");
      expect(reading?.percent).toBeUndefined();
      expect(deserializeAlerts(saved.get(MOVE_ALERTS_KEY))[0]?.exchange).toBeUndefined();
    }));

  test("desktop drops a lone expired receipt before sending a batch", () => {
    const messages: unknown[] = [];
    const batch = new QuoteEventBatcher(message => messages.push(message));
    batch.push({ target: { symbol: "AAPL" }, quote: { ...apple(210), receivedAt: Date.now() - 100_000 } });
    batch.flush();
    expect(messages).toHaveLength(0);
  });

  test("a saved stream print cannot supply a current tick or a desktop event", () => {
    const saved = quoteServedFromSavedCopy(apple(210), Date.now());
    const messages: unknown[] = [];
    const batch = new QuoteEventBatcher(message => messages.push(message));
    batch.push({ target: { symbol: "AAPL" }, quote: saved });
    batch.flush();
    expect(messages).toHaveLength(0);
    expect(streamTickFreshness(saved, Date.now())).toBeNull();
    expect(foldStreamTick(null, saved)).toBeNull();
  });

  test.each([
    ["desktop", "dispatch"], ["desktop", "application"], ["coordinator", "application"],
  ] as const)("%s keeps a fresh crossing when the final receipt expires before %s", (transport, delay) => {
    setSystemTime(Date.parse("2026-11-20T03:00:00Z"));
    const tick = (exchangeName: string, price: number, age = 0) => createTestQuote({
      symbol: "000001", exchangeName, price, currency: "CNY", marketState: "REGULAR", delivery: "stream",
      dataSource: "live", lastUpdated: Date.now(), receivedAt: Date.now() - age,
    });
    return watchLevel(createAlert("000001", "crosses", 3400, "SSE"), (frame, fires, stored) => {
      expect(frame(tick("SSE", 3200)).lastCheckedPrice).toBe(3200);
      const result = frame(tick("SSE", 3500), tick("SZSE", 3100, 89_000));
      expect(fires).toHaveLength(1);
      expect(result).toMatchObject({ status: "triggered", lastQuoteExchange: "SSE", lastCheckedPrice: 3500 });
      expect(stored()?.price).toBe(3500);
    }, transport, delay);
  });

  test.each([
    ["desktop", "dispatch"], ["desktop", "application"], ["coordinator", "application"],
  ] as const)("%s excludes a crossing on the same listing when its receipt expires before %s", (transport, delay) => {
    setSystemTime(Date.parse("2026-11-20T15:00:00Z"));
    return watchLevel(createAlert("AAPL", "above", 200, "NASDAQ"), (frame, fires, stored) => {
      expect(frame(apple(190)).lastCheckedPrice).toBe(190);
      frame({ ...apple(210), receivedAt: Date.now() - 89_000 }, apple(191));
      expect(fires).toHaveLength(0);
      expect(stored()?.price).toBe(191);
    }, transport, delay);
  });

  test.each(["PRE", "POST"] as const)("filtered %s ranges keep the session price through desktop batching", marketState => {
    const now = Date.parse(marketState === "PRE" ? "2026-11-20T13:00:00Z" : "2026-11-20T22:00:00Z");
    setSystemTime(now);
    const tick = (price: number, age: number) => ({
      ...apple(190, now - age), marketState: undefined,
      ...(marketState === "PRE" ? { preMarketPrice: price } : { postMarketPrice: price }),
    });
    const high = tick(210, 1000);
    const last = tick(191, 0);
    const wire = foldStreamTick(foldStreamTick(null, tick(230, 3000)), high);
    const restored = readStreamTickRange(JSON.parse(JSON.stringify(wire)), high);
    const range = mergeStreamTickRanges(restored, foldStreamTick(null, last)!);
    const shown = streamTicksAsShown(range, { ...last, marketState })!;
    expect(replayTicksSince(shown, now - 2000)).toMatchObject({
      high: { price: 210 }, low: { price: 191 }, last: 191, fellFromHigh: true,
    });
  });

  const { overnightMark, overnight } = sessionQuotes("XLK", { delivery: "stream" });
  const armed = overnightMark.lastUpdated;
  const midpoint = (price: number, book: number, updated: number, providerId = "second"): Quote => ({
    ...overnightMark, providerId, price, mark: price, overnightPrice: price,
    bidAskTime: armed + book, lastUpdated: armed + updated,
  });

  const priorBook = armed - 3 * 86_400_000;
  const refreshed = { ...midpoint(240, 0, 0), provenance: { priceBookTime: priorBook }, receivedAt: armed };

  test("polling rejects a prior session midpoint with a refreshed update and displayed book", () =>
    profile(async ({ saved, start, fires }) => {
      setSystemTime(priorBook - 1000);
      const rule = createAlert("XLK", "above", 220, "ARCA");
      saved.set(ALERTS_KEY, serializeAlerts([rule]));
      setSystemTime(armed);
      await start(() => refreshed);
      expect(fires).toHaveLength(0);
      expect(deserializeAlerts(saved.get(ALERTS_KEY))[0]?.lastCheckedPrice).toBeUndefined();
      expect(isCurrentAlertQuote(refreshed)).toBe(false);
      await start(() => midpoint(225, 0, 0));
      expect(fires).toHaveLength(1);
    }));

  test.each(["arming", "baseline", "eligible"])("a held midpoint permits poll fallback according to the %s cutoff", state =>
    profile(async ({ saved, start, fires }) => {
      setSystemTime(armed);
      const rule = createAlert("XLK", "above", 220, "ARCA");
      if (state === "baseline") Object.assign(rule, quoteAlertFields(midpoint(198, 1000, 1000), armed + 1000));
      saved.set(ALERTS_KEY, serializeAlerts([rule]));
      setSystemTime(armed + 3000);
      const held = { ...midpoint(199, state === "arming" ? -1000 : 500, 3000), receivedAt: Date.now() };
      const coordinator = new MarketDataCoordinator(createTestDataProvider());
      setSharedMarketDataCoordinator(coordinator);
      try {
        coordinator.primeCachedFinancials([{ instrument: rule, financials: createTestFinancials({ quote: held }) }]);
        expect(streamedAlertQuote(coordinator.getQuoteEntry(rule).data)?.price).toBe(199);
        let requests = 0;
        await start(() => {
          requests++;
          return midpoint(225, 3000, 3000, "first");
        });
        expect(requests).toBe(state === "eligible" ? 0 : 1);
        expect(fires).toHaveLength(requests);
      } finally {
        setSharedMarketDataCoordinator(null);
        coordinator.destroy();
      }
    }));

  test.each(["armed", "checked"])("a poll ignores an older midpoint book after the rule was %s", state =>
    profile(async ({ saved, start, fires }) => {
      setSystemTime(armed);
      const rule = createAlert("XLK", "above", 220, "ARCA");
      if (state === "checked") Object.assign(rule, quoteAlertFields(midpoint(198, 1000, 1000, "first"), armed + 1000));
      saved.set(ALERTS_KEY, serializeAlerts([rule]));
      setSystemTime(armed + 4000);
      await start(() => midpoint(240, state === "checked" ? 500 : -1000, 2000));
      expect(fires).toHaveLength(0);
      const checked = deserializeAlerts(saved.get(ALERTS_KEY))[0]!;
      expect(checked.lastCheckedPrice).toBe(rule.lastCheckedPrice);
      expect(checked.lastQuoteUpdatedAt).toBe(rule.lastQuoteUpdatedAt);
      await start(() => midpoint(225, 3000, 4000));
      expect(fires).toHaveLength(1);
      expect(deserializeAlerts(saved.get(ALERTS_KEY))[0]?.lastQuoteUpdatedAt).toBe(armed + 3000);
    }));

  test("a replayed midpoint keeps its own book time through an overnight trade or a later book", () => {
    const now = armed + 4000;
    setSystemTime(now);
    const tick = { price: 225, midpointTime: armed + 2000, lastUpdated: armed + 3000 };
    for (const last of [overnight, midpoint(199, 4000, 4000)]) {
      const quote = { ...last, receivedAt: now, provenance: { priceBookTime: now } };
      expect(alertQuoteAtTick(quote, tick, now, armed + 2500)).toBeNull();
      const replayed = alertQuoteAtTick(quote, tick, now, armed + 2000)!;
      expect(replayed).toMatchObject({ price: 225, overnightPriceKind: "mark", lastUpdated: tick.midpointTime });
      expect(priceBookTime(replayed)).toBe(tick.midpointTime);
      expect(quoteAlertFields(replayed, now).lastQuoteUpdatedAt).toBe(tick.midpointTime);
    }
  });

  test("the source book dates a midpoint but does not redate its regular close or a folded trade", () => {
    const now = armed + 4000;
    setSystemTime(now);
    const quote = { ...midpoint(199, 4000, 4000), receivedAt: now };
    rememberTickListing(quote, midpoint(199, 2000, 4000));
    const polled = alertQuote(quote, "XLK");
    expect(quoteAlertFields(polled, now).lastQuoteUpdatedAt).toBe(armed + 2000);
    const regular = regularSessionAlertQuote(polled)!;
    expect(quoteAlertFields(regular, now).lastQuoteUpdatedAt).toBe(Date.parse("2026-10-09T20:00:00Z"));
    const trade = alertQuoteAtTick(quote, { price: 201, lastUpdated: armed + 1000 }, now)!;
    expect(quoteAlertFields(trade, now).lastQuoteUpdatedAt).toBe(armed + 1000);
  });

  test("a midpoint explicitly missing its source book cannot borrow the displayed book or update time", () => {
    setSystemTime(armed + 4000);
    const undated = { ...midpoint(240, 2000, 3000), provenance: { priceBookTime: null } };
    expect(foldStreamTick(null, undated)).toBeNull();
    expect(isCurrentAlertQuote(undated)).toBe(false);
    expect(streamedAlertQuote({ ...undated, receivedAt: Date.now() })).toBeNull();
    expect(printedBeforeLastCheck(createAlert("XLK", "above", 220), undated)).toBe(true);
  });

  test("equal midpoints retain a later book even when its update arrived first", () => {
    setSystemTime(armed + 4000);
    const last = midpoint(225, 1000, 4000);
    const range = foldStreamTick(foldStreamTick(null, midpoint(225, 3000, 2000)), last)!;
    expect(carriesOtherPrices(range)).toBe(true);
    expect(streamTicksAsShown(range, last)).not.toBeNull();
    expect(replayTicksSince(range, armed + 2500)?.high.midpointTime).toBe(armed + 3000);
  });

  test.each(["PRE", "PREPRE", "POST", "POSTPOST", "CLOSED", "REGULAR", "untagged"] as const)(
    "desktop preserves equal prices across sessions starting in %s", tag => {
      setSystemTime(thursday);
      const marketState = tag === "untagged" ? undefined : tag;
      const rule = createAlert("AAPL", "above", 200, "NASDAQ");
      const pre = marketState === "PRE" || marketState === "PREPRE";
      const post = marketState === "POST" || marketState === "POSTPOST";
      const first = { ...apple(pre || post ? 190 : 210), marketState,
        preMarketPrice: pre ? 210 : undefined, postMarketPrice: post ? 210 : undefined };
      const last = { ...apple(190), marketState: pre ? "POST" as const : "PRE" as const,
        preMarketPrice: pre ? undefined : 210, postMarketPrice: pre ? 210 : undefined };
      let range: StreamTickRange | undefined;
      emitFrame(rule, "desktop", (_, ticks) => { range = ticks; }, [first, last]);
      expect(range?.prints).toHaveLength(2);
      const restored = quoteAtStreamTick(last, range!.prints![0]!)!;
      expect(restored.marketState).toBe(marketState);
      expect(restored.price).toBe(first.price);
      expect(restored.preMarketPrice).toBe(first.preMarketPrice);
      expect(restored.postMarketPrice).toBe(first.postMarketPrice);
      expect(restored.overnightPrice).toBeUndefined();
    });

  test.each(["trade", "mark"] as const)("desktop restores the overnight %s before a different kind of print", kind => {
    setSystemTime(armed + 3000);
    const trade = { ...overnight, providerId: "second", price: 210, overnightPrice: 210, lastTradePrice: 210 };
    const mark = midpoint(210, 1000, 2000);
    const [first, last] = kind === "trade" ? [trade, mark] as const : [mark, trade] as const;
    let range: StreamTickRange | undefined;
    emitFrame(createAlert("XLK", "above", 200, "ARCA"), "desktop", (_, ticks) => { range = ticks; }, [first, last]);
    expect(range?.prints).toHaveLength(2);
    const restored = quoteAtStreamTick(last, range!.prints![0]!)!;
    expect(restored.overnightPriceKind).toBe(kind);
    expect(restored.overnightPrice).toBe(210);
    expect(restored.mark).toBe(first.mark);
    expect(restored.lastTradeTime).toBe(first.lastTradeTime);
    expect(restored.lastUpdated).toBe(kind === "mark" ? armed + 1000 : trade.lastUpdated);
    expect(priceBookTime(restored)).toBe(priceBookTime(first));
  });

  // The original desktop batch contained only price edges and optional session views.
  const low = { price: 99, change: 9, changePercent: 10, lastUpdated: thursday + 1000 };
  const high = { price: 101, change: 0, changePercent: 0, lastUpdated: thursday + 2000 };
  const edges = { low, high, last: 101, roseFromLow: true, fellFromHigh: false };
  const legacy = { ...edges, regular: { ...edges, latest: high } };

  test.each([false, true])("a move needs a listed range to use earlier price edges (listed %j)", listed => {
    setSystemTime(thursday + 2000);
    const first = { ...apple(99), ...low, previousClose: 90 };
    const last = { ...apple(101), ...high, previousClose: 101 };
    const wire = listed ? listedWire([first, last]) : legacy;
    setSystemTime(thursday);
    return watchLevel({ ...createAlert("AAPL", "above", 5, "NASDAQ"), move: true }, (frame, fires) => {
      frame(apple(100));
      setSystemTime(thursday + 2000);
      frame(first, last);
      expect(fires).toHaveLength(listed ? 1 : 0);
    }, { wire });
  });

  for (const carry of [false, true]) {
    test.each(["eligible", "regular", "before arming", "before baseline", "stale", "unlisted"] as const)(
      `only verified move readings survive a modern tick (carried ${carry}, %s)`, kind => {
        const earlier = { ...low, lastUpdated: kind === "stale" ? thursday - 86_400_000 : low.lastUpdated };
        const first = { ...apple(99), ...earlier, previousClose: 90 };
        const last = { ...apple(101), ...high, previousClose: 101 };
        setSystemTime(thursday + 2000);
        const wire = kind === "unlisted" ? legacy : listedWire([first, last]);
        setSystemTime(kind === "before arming" ? thursday + 1500 : kind === "stale" ? thursday - 86_401_000 : thursday);
        const rule = { ...createAlert("AAPL", "above", 5, "NASDAQ"), move: true,
          regularHoursOnly: kind === "regular" ? true as const : undefined };
        return watchLevel(rule, (frame, fires) => {
          if (kind === "before baseline") setSystemTime(thursday + 1500);
          frame(apple(100, kind === "before arming" ? thursday : Date.now()));
          setSystemTime(thursday + 3000);
          frame(first, last, { ...apple(102), change: 0, changePercent: 0, previousClose: 102 });
          expect(fires).toHaveLength(kind === "eligible" || kind === "regular" ? 1 : 0);
        }, { wire, carry });
      });
  }

  test.each([3200, 3450])("unlisted Shenzhen edges cannot trigger a Shanghai alert ending at %i", price => {
    const time = Date.parse("2026-11-20T03:00:00Z");
    setSystemTime(time - 60_000);
    const print = (exchangeName: string, price: number, offset: number) => createTestQuote({
      symbol: "000001", exchangeName, price, currency: "CNY", lastUpdated: time + offset,
      marketState: "REGULAR", delivery: "stream", dataSource: "live",
    });
    const wrong = print("SZSE", 3550, 1000);
    const last = print("SSE", price, 2000);
    const edge = ({ price, lastUpdated }: Quote) => ({ price, lastUpdated });
    // The original wire grouped by request and omitted the identity of each edge.
    const span = { high: edge(wrong), low: edge(last), last: price, roseFromLow: false, fellFromHigh: true };
    const legacy = { ...span, regular: { ...span, latest: edge(last) } };
    return watchLevel(createAlert("000001", "above", 3400, "SSE"), (frame, fires, stored) => {
      expect(frame(print("SSE", 3200, -60_000)).lastCheckedPrice).toBe(3200);
      setSystemTime(time + 2000);
      const result = frame(wrong, last);
      expect(stored()?.price).toBe(price);
      expect(fires).toHaveLength(price > 3400 ? 1 : 0);
      expect(result).toMatchObject({ status: price > 3400 ? "triggered" : "active",
        lastCheckedPrice: price, lastQuoteExchange: "SSE", lastQuoteUpdatedAt: time + 2000 });
    }, { wire: legacy });
  });

  function listedWire(arrivals: Quote[]) {
    return arrivals.reduce<StreamTickRange | null>(foldStreamTick, null)!;
  }

  function legacyWire(arrivals: Quote[]) {
    const batch = listedWire(arrivals);
    const edge = ({ price, lastUpdated }: typeof batch.low) => ({ price, lastUpdated });
    const flat = (view: StreamTickRange) => ({
      high: edge(view.high), low: edge(view.low), last: view.last,
      roseFromLow: view.roseFromLow, fellFromHigh: view.fellFromHigh,
    });
    const sessions = batch.sessions && {
      PRE: batch.sessions.PRE && flat(batch.sessions.PRE),
      POST: batch.sessions.POST && flat(batch.sessions.POST),
    };
    return { ...flat(batch), sessions, regular: batch.regular && { ...flat(batch.regular), latest: edge(batch.regular.latest) } };
  }

  test.each([
    ["PRE", 3, -1, true], ["POST", 3, -1, true], ["POST", -1, 3, true],
    ["PRE", 3, -1, false], ["POST", 3, -1, false], ["POST", -1, 3, false],
  ] as const)("retained %s edges require listing and observation time (low %i, high %i, listed %j)", (session, lowAt, highAt, listed) => {
    const time = session === "PRE" ? Date.parse("2026-11-20T13:00:00Z") : close + 120_000;
    const print = (seconds: number, price: number, extended: number) => ({
      ...apple(price, time + seconds * 1000), marketState: undefined,
      ...(session === "PRE" ? { preMarketPrice: extended } : { postMarketPrice: extended }),
    });
    setSystemTime(time + 3000);
    const first = print(lowAt, 90, 95);
    const last = print(-2, 94, 97);
    // The extended high has no corresponding edge in the headline view.
    const arrivals = [first, print(highAt, 92, 120), last];
    const wire = listed ? listedWire(arrivals) : legacyWire(arrivals);
    expect(wire.low).toMatchObject({ price: 90, lastUpdated: time + lowAt * 1000 });
    expect(wire.sessions?.[session]?.high).toMatchObject({ price: 120, lastUpdated: time + highAt * 1000 });
    setSystemTime(time);
    const snapshot = { ...print(0, 94, 98), marketState: session, delivery: undefined };
    const rule = createAlert("AAPL", "above", 100, "NASDAQ");
    return watchLevel(rule, (frame, fires, stored) => {
      setSystemTime(time + 3000);
      const result = frame(first, last);
      expect(stored()?.lastUpdated).toBe(time);
      expect(fires).toHaveLength(listed && highAt > 0 ? 1 : 0);
      expect(result).toMatchObject({ status: listed && highAt > 0 ? "triggered" : "active",
        lastCheckedPrice: !listed ? 98 : highAt > 0 ? 120 : 95, lastQuoteUpdatedAt: listed ? time + 3000 : time });
    }, { wire, snapshot });
  });

  test.each(["POST", "REGULAR", "untagged"] as const)("a retained %s snapshot preserves arrival order after filtering", session => {
    const time = session === "REGULAR" ? thursday : close + 120_000;
    setSystemTime(time);
    const print = (price: number, seconds: number) => session === "REGULAR"
      ? apple(price, time + seconds * 1000)
      : { ...apple(105, time + seconds * 1000), marketState: session === "POST" ? session : undefined, postMarketPrice: price };
    const snapshot = { ...print(108, 0), marketState: session === "untagged" ? "POST" as const : session, delivery: undefined };
    const rule = { ...createAlert("AAPL", "crosses", 100, "NASDAQ"),
      regularHoursOnly: session === "REGULAR" ? true as const : undefined };
    setSystemTime(time + 3000);
    const first = print(110, 3);
    const last = print(100, -2);
    const wire = listedWire([first, print(100, 2), print(105, -1), last]);
    expect(wire.sessions?.POST ?? wire).toMatchObject({ roseFromLow: true, fellFromHigh: true, last: 100 });
    setSystemTime(time);
    return watchLevel(rule, (frame, fires, stored) => {
      setSystemTime(time + 3000);
      const result = frame(first, last);
      expect(stored()?.lastUpdated).toBe(time);
      expect(fires).toHaveLength(0);
      expect(result).toMatchObject({ status: "active", lastCheckedPrice: 100 });
    }, { wire, snapshot });
  });

  test("regular replay keeps arrival positions through cutoff and session filtering", () => {
    setSystemTime(close + 1000);
    const range = listedWire([
      apple(210, close - 4000), apple(191, close - 1000), afterClose(),
      { ...apple(200, close - 1000), exchangeName: "NYSE" }, apple(200, close - 1000),
    ]);
    const replay = replayTicksSince(range, close - 3000)!;
    expect(replay.arrivals).toEqual([1, 2, 4]);
    expect(replay.regular?.prints?.map(print => print.price)).toEqual([191, 200]);
    expect(replay.regular?.arrivals).toEqual([1, 4]);
  });

  test("a cutoff preserves the order of the remaining listed prints", () => {
    const cutoff = close + 60_000;
    setSystemTime(close + 240_000);
    const post = (price: number, seconds: number) => ({
      ...apple(105, close + seconds * 1000), marketState: "POST" as const, postMarketPrice: price,
    });
    // Only the two delayed posts establish a rise after touching 100.
    const quote = post(100, 40);
    const regular = apple(105, close - 60_000);
    const wire = listedWire([regular, post(110, 120), post(100, 180), post(105, 30), quote]);
    expect(wire).toMatchObject({ roseFromLow: true, fellFromHigh: true, last: 100 });
    const range = readStreamTickRange(wire, quote)!;
    const replay = replayTicksSince(range, cutoff)!;
    const rule = { ...createAlert("AAPL", "crosses", 100, "NASDAQ"), createdAt: cutoff, lastCheckedPrice: 108 };
    expect(tickTrigger(rule, replay)).toBeNull();
    expect(replay.roseFromLow).toBe(false);
    expect(replay.fellFromHigh).toBe(true);
    expect(replay).toMatchObject({ low: { price: 100 }, high: { price: 110 } });
    expect(tickTrigger({ ...rule, targetPrice: 105 }, replay)?.price).toBe(100);
    const departure = foldStreamTick(range, post(107, 240))!;
    expect(tickTrigger(rule, replayTicksSince(departure, cutoff)!)).not.toBeNull();
    return watchLevel(rule, (frame, fires) => {
      frame(regular, quote);
      expect(fires).toHaveLength(0);
    }, { wire });
  });

  test("only a range with a matching listing can supply earlier ticks", () => {
    setSystemTime(thursday + 2000);
    const last = apple(101);
    const modern = foldStreamTick(foldStreamTick(null, apple(99)), last)!;
    const { listing, quote: _quote, ...unlisted } = modern;
    for (const invalid of [unlisted, { ...legacy, listing: null }, { ...legacy, listing: "" },
      { ...legacy, listing: "other" }, { ...legacy, prints: [] }, { ...legacy, others: [] },
      { ...legacy, low: { ...low, session: {} } }, { ...legacy, high: { ...high, regular: true } },
      { ...legacy, regular: { ...legacy.regular, latest: { ...high, midpointTime: high.lastUpdated } } },
      { ...legacy, sessions: { POST: { ...edges, prints: [] } } }]) {
      expect(readStreamTickRange(invalid, last)).toBeUndefined();
    }
    expect(readStreamTickRange(legacy)).toBeUndefined();
    expect(readStreamTickRange(legacy, apple(100))).toBeUndefined();
    expect(readStreamTickRange(modern, apple(100))).toBeUndefined();
    const foreign = { ...last, exchangeName: "LSE", currency: "GBP" };
    expect(readStreamTickRange(modern, foreign)).toBeUndefined();
    const siblings = [{ ...legacy, quote: last }, { ...legacy, quote: foreign, listing }];
    expect(readStreamTickRange({ ...modern, others: siblings }, last)?.others).toBeUndefined();
    expect(readStreamTickRange(legacy, last)).toBeUndefined();
    const listed = readStreamTickRange(modern, last)!;
    expect(streamTicksAsShown(listed, foreign)).toBeNull();
    const merged = mergeStreamTickRanges(listed, foldStreamTick(null, foreign)!);
    expect(merged.low.price).toBe(101);
    expect(merged.others?.[0]?.listing).toBe(listing);
    expect(merged.others?.[0]?.low.price).toBe(99);
  });

  for (const transport of ["coordinator", "desktop"] as const) {
    test.each([
      ["POST", "above", [[110], [108, 100], [101, 100]]],
      ["POST", "below", [[90, 89], [92, 100], [99, 100]]],
      ["POST", "above", [[108, 100], [108, 107]]],
      ["POST", "above", [[108, 107], [108, 100], [108, 107]]],
      ["POST", "above", [[108, 100], [108]]],
      ["PRE", "above", [[108, 100], [108, 107]]],
      ["PRE", "above", [[108, 100], [108]]],
      ["REGULAR", "above", [[110, 109], [108, 100], [101, 100]]],
      ["REGULAR", "above", [[108, 100], [108, 107]]],
    ] as const)(`${transport} judges each %s move %s 5 percent in %j`, (marketState, condition, prints) => {
      const start = marketState === "REGULAR" ? thursday : close + (marketState === "POST" ? 1 : -8) * 3_600_000;
      setSystemTime(start);
      const rule: AlertRule = { ...createAlert("AAPL", condition, 5, "NASDAQ"), move: true,
        regularHoursOnly: marketState === "REGULAR" ? true : undefined };
      const tick = (offset: number, price: number, previousClose?: number): Quote => {
        const change = previousClose == null ? undefined : price - previousClose;
        const percent = previousClose == null ? undefined : (price - previousClose) / previousClose * 100;
        const quote = { ...apple(100, start + offset), marketState, previousClose };
        if (marketState === "POST") return { ...quote, postMarketPrice: price };
        if (marketState === "PRE") return { ...quote, preMarketPrice: price, preMarketChange: change, preMarketChangePercent: percent };
        return { ...quote, price, change: change ?? NaN, changePercent: percent ?? NaN };
      };
      return watchLevel(rule, (frame, fires) => {
        frame(tick(0, 100, 100));
        setSystemTime(start + 4000);
        frame(...prints.map(([price, reference], index) => tick((index + 1) * 1000, price, reference)));
        expect(fires).toHaveLength(1);
      }, transport);
    });

    test.each([true, false])(`${transport} replays only eligible regular moves at the bell (interior gain %j)`, gain => {
      setSystemTime(close - 5000);
      const rule = { ...createAlert("AAPL", "above", 5, "NASDAQ"), move: true, regularHoursOnly: true as const };
      return watchLevel(rule, (frame, fires) => {
        frame(apple(100));
        setSystemTime(close + 1000);
        const post = { ...afterClose(), postMarketPrice: 115, previousClose: 100 };
        frame({ ...apple(115, close - 6000), change: 15, changePercent: 15 }, apple(110, close - 3000),
          { ...apple(108, close - 2000), change: gain ? 8 : 1, changePercent: gain ? 8 : 1 }, apple(101, close - 1000),
          ...(gain ? [] : [post]));
        expect(fires).toHaveLength(gain ? 1 : 0);
      }, transport);
    });

    test.each(["PRE", "POST"] as const)(`${transport} keeps equal prices with distinct moves in the projected %s view`, marketState => {
      const now = close + (marketState === "POST" ? 1 : -8) * 3_600_000;
      setSystemTime(now);
      const last = { ...apple(100), marketState: undefined, previousClose: 107,
        ...(marketState === "POST" ? { postMarketPrice: 108 } : { preMarketPrice: 108 }) };
      const first = { ...last, lastUpdated: now - 1000,
        ...(marketState === "PRE" ? { preMarketChange: 8, preMarketChangePercent: 8 } : { previousClose: 100 }) };
      let range: StreamTickRange | null = null;
      emitFrame(createAlert("AAPL", "above", 5, "NASDAQ"), transport, (quote, ticks) => {
        range = ticks ?? foldStreamTick(range, quote);
      }, [first, last]);
      const shown = streamTicksAsShown(range!, { ...last, marketState });
      expect(shown?.prints).toHaveLength(2);
      expect(shown?.prints?.[0]?.changePercent).toBe(8);
      expect(shown?.prints?.[1]?.changePercent).toBeCloseTo(100 / 107);
    });

    test.each([["POST", true], ["POST", false], ["PRE", true], ["PRE", false]] as const)(
      `${transport} replays a %s price without borrowing the final close (move %j)`, (marketState, move) => {
        const start = Date.parse(marketState === "POST" ? "2026-11-20T22:00:00Z" : "2026-11-20T13:00:00Z");
        setSystemTime(start);
        const rule = { ...createAlert("AAPL", "above", move ? 5 : 105, "NASDAQ"), move };
        const tick = (price: number, offset: number, previousClose?: number): Quote => ({
          ...apple(100, start + offset), marketState, previousClose,
          ...(marketState === "POST" ? { postMarketPrice: price } : {
            preMarketPrice: price,
            preMarketChange: previousClose == null ? undefined : price - previousClose,
            preMarketChangePercent: previousClose == null ? undefined : (price - previousClose) / previousClose * 100,
          }),
        });
        return watchLevel(rule, (frame, fires) => {
          frame(tick(100, 0, 100));
          setSystemTime(start + 2000);
          frame(tick(110, 1000), tick(101, 2000, 100));
          expect(fires).toHaveLength(move ? 0 : 1);
          if (move) {
            setSystemTime(start + 4000);
            // The reverse frame still has a valid move at the high.
            frame(tick(110, 3000, 100), tick(101, 4000));
            expect(fires).toHaveLength(1);
          }
        }, transport);
      });

    test.each([true, false])(`${transport} replays overnight prices with their own regular close (present %j)`, present => {
      setSystemTime(armed + 2000);
      const undated = { ...overnight, price: 210, overnightPrice: 210, overnightChange: undefined,
        overnightChangePercent: undefined, regularClose: undefined, regularCloseSessionDate: undefined,
        regularChange: undefined, regularChangePercent: undefined, previousClose: undefined, changeSessionDate: undefined };
      const first = present ? overnight : undated;
      const last = { ...(present ? undated : overnight), lastUpdated: armed + 2000 };
      let range: StreamTickRange | null = null;
      emitFrame(createAlert("XLK", "above", 205, "ARCA"), transport, (quote, ticks) => {
        range = ticks ?? foldStreamTick(range, quote);
      }, [first, last]);
      const restored = quoteAtStreamTick(last, range!.prints![0]!)!;
      expect(getExtendedSessionDisplay(restored)).toEqual(getExtendedSessionDisplay(first));
      expect(restored.previousClose).toBe(first.previousClose);
      expect(restored.regularClose).toBe(first.regularClose);
      expect(restored.regularCloseSessionDate).toBe(first.regularCloseSessionDate);
      expect(restored.changeSessionDate).toBe(first.changeSessionDate);
      expect(restored.regularChange).toBe(first.regularChange);
      expect(restored.regularChangePercent).toBe(first.regularChangePercent);
    });

    test.each(["price", "touch", "move", "arming", "unpersisted", "PRE", "POST"] as const)(
      `${transport} filters older folded prints before choosing a same-session crossing (%s)`, kind => {
        const first = Date.parse(kind === "PRE" ? "2026-11-20T13:00:00Z"
          : kind === "POST" ? "2026-11-20T22:00:00Z" : "2026-11-20T15:00:00Z");
        setSystemTime(first);
        const move = kind === "move";
        const rule = { ...createAlert("AAPL", kind === "touch" ? "crosses" : "above", move ? 5 : 200, "NASDAQ"),
          move, createdAt: kind === "arming" ? first : first - 5000 };
        const tick = (price: number, offset: number) => ({
          ...apple(price, first + offset), changePercent: price > 200 ? 8 : 1,
          ...(kind === "PRE" ? { marketState: "PRE" as const, preMarketPrice: price }
            : kind === "POST" ? { marketState: "POST" as const, postMarketPrice: price } : {}),
        });
        return watchLevel(rule, (frame, fires) => {
          frame(tick(190, kind === "arming" ? -2000 : 0));
          setSystemTime(first + 2000);
          if (kind === "unpersisted") frame(tick(192, 1000));
          const delayed = kind === "unpersisted" ? 500 : -1000;
          frame(tick(kind === "touch" ? 200 : 210, delayed), tick(191, 2000));
          expect(fires).toHaveLength(0);
          setSystemTime(first + 4000);
          // A rejected high cannot hide a smaller eligible crossing.
          frame(tick(230, delayed), tick(kind === "touch" ? 200 : 210, 3000), tick(192, 4000));
          expect(fires).toHaveLength(1);
        }, transport);
      });

    test.each(["above", "crosses", "touch", "move"] as const)(
      `${transport} replays an earlier crossing across compatible venues (%s)`, kind => {
        setSystemTime(thursday);
        const move = kind === "move";
        const rule = { ...createAlert("AAPL", kind === "crosses" || kind === "touch" ? "crosses" : "above",
          move ? 5 : 200, "NASDAQ"), move };
        return watchLevel(rule, (frame, fires) => {
          frame(apple(190));
          setSystemTime(thursday + 3000);
          const result = frame({ ...apple(kind === "touch" ? 200 : 210, thursday + 1000), changePercent: 8 },
            { ...apple(191, thursday + 2000), exchangeName: "NYSE", changePercent: 1 },
            { ...apple(192), changePercent: 1 });
          expect(fires).toHaveLength(1);
          if (!move) expect(result).toMatchObject({ lastCheckedPrice: 192, lastQuoteUpdatedAt: thursday + 3000 });
        }, transport);
      });

    test.each(["live", "after close"] as const)(
      `${transport} replays tied prints across venues in arrival order (%s)`, session => {
        setSystemTime(close - 3000);
        const rule = createAlert("AAPL", "crosses", 200, "NASDAQ");
        return watchLevel(rule, (frame, fires) => {
          expect(frame(apple(190)).lastCheckedPrice).toBe(190);
          const at = close - 1000;
          setSystemTime(session === "live" ? at : close + 1000);
          const result = frame(apple(191, at), { ...apple(200, at), exchangeName: "NYSE" }, apple(200, at));
          expect(result.status).toBe("active");
          expect(fires).toHaveLength(0);
          // Touching the level twice leaves the next departure as the crossing.
          setSystemTime(Date.now() + 500);
          expect(frame(apple(192, at + 500)).status).toBe("triggered");
          expect(fires).toEqual([`price:${rule.id}`]);
        }, transport);
      });

    test(`${transport} orders a delayed print before later touches across venues`, () => {
      setSystemTime(thursday);
      return watchLevel(createAlert("AAPL", "crosses", 200, "NASDAQ"), (frame, fires) => {
        frame(apple(190));
        setSystemTime(thursday + 2000);
        frame({ ...apple(200), exchangeName: "NYSE" }, apple(191, thursday + 1000), apple(200));
        expect(fires).toHaveLength(0);
      }, transport);
    });

    test(`${transport} keeps the cutoff and touch order across compatible venues`, () => {
      setSystemTime(thursday);
      return watchLevel(createAlert("AAPL", "crosses", 200, "NASDAQ"), (frame, fires) => {
        frame(apple(190));
        setSystemTime(thursday + 3000);
        frame(apple(210, thursday - 1000), apple(191, thursday + 1000),
          { ...apple(200, thursday + 2000), exchangeName: "NYSE" }, apple(200));
        expect(fires).toHaveLength(0);
        setSystemTime(thursday + 4000);
        frame(apple(192));
        expect(fires).toHaveLength(1);
      }, transport);
    });

    test.each([191, 210])(`${transport} keeps an eligible crossing before a delayed final print at %i`, last => {
      setSystemTime(thursday);
      return watchLevel(createAlert("AAPL", "above", 200, "NASDAQ"), (frame, fires) => {
        frame(apple(190));
        setSystemTime(thursday + 2000);
        const result = frame(apple(210), apple(last, thursday - 1000));
        expect(fires).toHaveLength(1);
        expect(result.lastQuoteUpdatedAt).toBe(thursday + 2000);
      }, transport);
    });

    test(`${transport} excludes a saved regular option high from a genuine closing frame`, () => {
      const regular = Date.parse("2026-12-04T20:59:00Z");
      const printed = Date.parse("2026-12-04T21:15:00Z");
      const symbol = "SPY261218C00600000";
      const closing = createTestQuote({
        symbol, exchangeName: "ARCA", instrumentType: "OPTION", price: 12.5, delivery: "stream", dataSource: "live",
        marketState: "CLOSED", lastUpdated: printed, bidAskTime: printed,
      });
      const high = { ...closing, marketState: "REGULAR" as const, lastUpdated: regular, bidAskTime: regular, price: 16 };
      const saved = quoteServedFromSavedCopy(high, regular);
      setSystemTime(regular - 60_000);
      const rule = createAlert(symbol, "above", 15, "ARCA");
      return watchLevel(rule, (frame, fires, stored) => {
        expect(frame({ ...high, lastUpdated: Date.now(), bidAskTime: Date.now(), price: 12 }).lastCheckedPrice).toBe(12);
        setSystemTime(printed + 60_000);
        const result = frame(saved, closing);
        expect(fires).toHaveLength(0);
        expect(result).toMatchObject({ status: "active", lastCheckedPrice: 12.5 });
        expect(stored()?.price).toBe(12.5);
        expect(streamTickFreshness(saved, Date.now())).toBeNull();
        expect(foldStreamTick(foldStreamTick(null, saved), closing)?.high.price).toBe(12.5);
        const before = stored();
        frame(saved);
        expect(stored()).toBe(before);
        expect(fires).toHaveLength(0);
        // Even a genuine regular high is now older than the accepted close.
        expect(frame(high, closing).status).toBe("active");
        expect(frame({ ...closing, price: 16, lastUpdated: printed + 1000 },
          { ...closing, lastUpdated: printed + 2000 }).status).toBe("triggered");
      }, transport);
    });

    test(`${transport} rejects a prior session midpoint with a refreshed update`, () => {
      setSystemTime(priorBook - 1000);
      const rule = createAlert("XLK", "above", 220, "ARCA");
      setSystemTime(armed);
      return watchLevel(rule, (frame, fires) => {
        expect(frame(refreshed).status).toBe("active");
        expect(fires).toHaveLength(0);
        expect(streamTickFreshness(refreshed, armed)).toBeNull();
        expect(streamedAlertQuote(refreshed)).toBeNull();
        expect(frame(midpoint(225, 0, 0)).status).toBe("triggered");
      }, transport);
    });

    const postSnapshot = { ...apple(191, close + 120_000), marketState: "POST" as const, postMarketPrice: 192 };
    const postHigh = { ...postSnapshot, postMarketPrice: 210, lastUpdated: close + 240_000 };
    const lateRegular = apple(191, close - 60_000);
    const lateClose = close + 4 * 60 * 60_000;
    const beforeOpen = Date.parse("2026-11-20T08:00:00Z");
    test.each([
      ["above", "REGULAR", apple(190, thursday), [apple(210, thursday + 2000), apple(191, thursday - 1000)], [210]],
      ["crosses", "REGULAR", apple(190, thursday), [
        apple(210, thursday + 2000), apple(230, thursday - 2000), apple(192, thursday + 3000), apple(191, thursday - 1000),
      ], [210, 192]],
      ["above", "POST", postSnapshot, [postHigh, lateRegular], [210]],
      ["crosses", "untagged", postSnapshot, [{ ...postHigh, marketState: undefined }, lateRegular], [210]],
      ["above", "POSTPOST", { ...apple(192, lateClose + 120_000), marketState: "CLOSED" }, [
        { ...postHigh, marketState: "POSTPOST", lastUpdated: lateClose + 240_000 }, lateRegular,
      ], [210]],
      ["above", "PREPRE", { ...apple(192, beforeOpen + 120_000), marketState: "CLOSED" }, [
        { ...apple(191, beforeOpen + 240_000), marketState: "PREPRE", preMarketPrice: 210 }, apple(191, thursday),
      ], [210]],
    ] as const)(
      `${transport} retains the snapshot and delivers the earlier crossing to a polled %s rule (%s)`, (condition, session, base, quotes, prices) =>
        profile(async ({ saved, start, fires }) => {
          setSystemTime(base.lastUpdated);
          const rule = createAlert("AAPL", condition, 200, "NASDAQ");
          saved.set(ALERTS_KEY, serializeAlerts([rule]));
          const clock = createManualFrameDriver(100);
          let emit!: (quote: Quote, ticks?: StreamTickRange) => void;
          const coordinator = new MarketDataCoordinator(createTestDataProvider({
            subscribeQuotes: ([target], onQuote) => {
              emit = (quote, ticks) => onQuote(target!, quote, ticks);
              return () => {};
            },
          }), { frames: new DataFrameScheduler(clock.driver) });
          setSharedMarketDataCoordinator(coordinator);
          try {
            const snapshot = { ...base, delivery: undefined };
            const financials = createTestFinancials({ quote: snapshot, profile: { sector: "Technology" } });
            coordinator.primeCachedFinancials([{ instrument: rule, financials }]);
            const held = coordinator.getQuoteEntry(rule);
            await start(() => snapshot);
            expect(deserializeAlerts(saved.get(ALERTS_KEY))[0]?.lastCheckedPrice).toBe(alertQuote(snapshot, "AAPL").price);
            const key = buildQuoteKey(rule);
            const frames = coordinator.followStreamFrames([key], () => {});
            setSystemTime(Math.max(...quotes.map(quote => quote.lastUpdated)));
            emitFrame(rule, transport, emit, quotes);
            clock.advance(2500);
            expect(coordinator.getQuoteEntry(rule)).toBe(held);
            expect(fires).toHaveLength(1);
            const [frame] = frames.take().get(key)!;
            expect(frame?.quote).toBeNull();
            expect(frame?.range?.prints?.map(tick => tick.price)).toEqual([...prices]);
            const last = prices.at(-1)!;
            expect(frame?.range).toMatchObject({ high: { price: 210 }, low: { price: last }, last });
            expect(frame?.range?.quote?.marketState).toBe(session === "untagged" ? "POST" : session);
            expect(streamedAlertQuote(frame?.range?.quote)?.price).toBe(last);
            expect(deserializeAlerts(saved.get(ALERTS_KEY))[0]).toMatchObject({ status: "triggered", lastCheckedPrice: last });
          } finally {
            setSharedMarketDataCoordinator(null);
            coordinator.destroy();
          }
        }));

    test.each(["folded", "final"] as const)(
      `${transport} rejects an older midpoint book from another feed (%s)`, position => {
        setSystemTime(armed);
        return watchLevel(createAlert("XLK", "above", 220, "ARCA"), (frame, fires) => {
          setSystemTime(armed + 1000);
          expect(frame(midpoint(198, 1000, 1000, "first")).lastCheckedPrice).toBe(198);
          setSystemTime(armed + 3000);
          const oldHigh = midpoint(240, position === "folded" ? -1000 : 500, 2000);
          const result = position === "folded" ? frame(oldHigh, midpoint(199, 3000, 3000)) : frame(oldHigh);
          expect(fires).toHaveLength(0);
          expect(result.status).toBe("active");
          if (position === "final") expect(result.lastQuoteUpdatedAt).toBe(armed + 1000);
          setSystemTime(armed + 5000);
          frame(midpoint(225, 4000, 4500), midpoint(199, 5000, 5000));
          expect(fires).toHaveLength(1);
        }, transport);
      });

    test.each([["TSX", "CAD"], ["TSX", "USD"], ["NYSE", "CAD"]] as const)(
      `${transport} keeps a NYSE midpoint crossing after a %s/%s withdrawal`, (venue, currency) => {
        const { overnightMark, weekend } = sessionQuotes("RY", {
          providerId: "gloomberb-cloud", dataSource: "live", delivery: "stream", listingExchangeName: "NYSE",
        });
        const book = (minute: number) => overnightMark.lastUpdated + minute * 60_000;
        const mark = (minute: number, price: number) => ({
          ...overnightMark, price, overnightPrice: price, mark: price, bidAskTime: book(minute), lastUpdated: book(minute),
        });
        const withdrawal = { ...weekend, listingExchangeName: venue, currency, stale: true, bidAskTime: book(3) };
        setSystemTime(book(0));
        return watchLevel(createAlert("RY", "above", 220, "NYSE"), (frame, fires, stored) => {
          expect(frame(mark(0, 198)).lastCheckedPrice).toBe(198);
          setSystemTime(book(4));
          const result = frame(withdrawal, mark(2, 240));
          expect(fires).toHaveLength(1);
          expect(result).toMatchObject({ status: "triggered", lastCheckedPrice: 240, lastQuoteCurrency: "USD" });
          expect(stored()).toMatchObject({ price: 240, currency: "USD" });
        }, transport);
      });

    test.each(["sibling range", "source switch", "sibling withdrawal", "trade", "separate frames", "implicit withdrawal"] as const)(
      `${transport} cannot trigger on a withdrawn midpoint (%s)`, scenario => {
        const { overnightMark, weekend, overnight } = sessionQuotes("XLK", { providerId: "gloomberb-cloud", dataSource: "live", delivery: "stream" });
        const book = (minute: number) => overnightMark.lastUpdated + minute * 60_000;
        const mark = (minute: number, price: number): Quote => ({
          ...overnightMark, price, overnightPrice: price, mark: price, bidAskTime: book(minute), lastUpdated: book(minute),
        });
        const withdrawal = { ...weekend, bidAskTime: book(3), stale: true };
        const other = (minute: number, price = 200) => ({ ...mark(minute, price), providerId: "other" });
        const late = { ...mark(2.5, 240), lastUpdated: book(4) };
        setSystemTime(book(0));
        return watchLevel(createAlert("XLK", "above", 220, "ARCA"), (frame, fires) => {
          expect(frame(mark(0, 198)).lastCheckedPrice).toBe(198);
          setSystemTime(book(4));
          if (scenario === "implicit withdrawal") {
            frame(mark(1, 201));
            const removed = { ...weekend, bidAskTime: book(3), receivedAt: Date.now() };
            expect(streamedAlertQuote(removed)).toBeNull();
            frame(removed);
            frame(other(3.5));
            frame(late);
          }
          if (scenario === "sibling range") frame(withdrawal);
          if (scenario === "source switch") frame(mark(1, 201), withdrawal, other(2));
          if (scenario === "sibling withdrawal") frame(mark(1, 201), other(1), withdrawal, other(0.5, 245), other(2), late);
          if (scenario === "trade") frame({ ...overnight, bidAskTime: book(2), lastUpdated: book(2) }, withdrawal, late);
          if (scenario === "separate frames") {
            frame(other(1));
            frame(withdrawal);
            frame(late);
          }
          const result = frame(late, mark(4, 199), { ...mark(4, 150), symbol: "XLF" });
          expect(fires).toHaveLength(0);
          expect(result).toMatchObject({ status: "active", lastCheckedPrice: 199 });
          setSystemTime(book(5));
          expect(frame(mark(5, 225)).status).toBe("triggered");
        }, transport);
      });

    test(`${transport} ignores a lone expired receipt without replacing the stored quote`, () =>
      watchLevel(createAlert("AAPL", "above", 200, "NASDAQ"), (frame, fires, stored) => {
        frame(apple(190));
        const before = stored();
        expect(before?.price).toBe(190);
        const result = frame({ ...apple(210), receivedAt: Date.now() - 100_000 });
        expect(fires).toHaveLength(0);
        expect(stored()).toBe(before);
        expect(result).toMatchObject({ status: "active", lastCheckedPrice: 190 });
        expect(frame(apple(210)).status).toBe("triggered");
      }, transport));

    test.each(["new", "rearmed"] as const)(
      `${transport} regular replay cannot establish a baseline for a %s rule`, kind => {
        const rule = { ...createAlert("AAPL", "above", 200, "NASDAQ"), regularHoursOnly: true as const };
        return watchLevel(rule, (frame, fires, stored, replace) => {
          setSystemTime(close - 3000);
          if (kind === "rearmed") {
            frame(apple(190));
            setSystemTime(close - 2000);
            replace(rearmAlert(rule));
          }
          const before = stored();
          setSystemTime(close + 1000);
          const result = frame(apple(210, close - 1000), apple(191, close - 500));
          expect(fires).toHaveLength(0);
          expect(result.lastCheckedPrice).toBeUndefined();
          expect(stored()).toBe(before);
        }, transport);
      });

    test.each([
      ["above", 1, false], ["below", -1, false],
      ["crosses", 1, false], ["crosses", -1, false],
      ["above", 1, true], ["below", -1, true],
    ] as const)(`${transport} keeps the post-arming crossing for %s (direction %i, move %j)`, (condition, direction, move) => {
      const rule = { ...createAlert("AAPL", condition, move ? 5 : 200, "NASDAQ"),
        regularHoursOnly: true as const, move, createdAt: close - 4000 };
      return watchLevel(rule, (frame, fires, stored) => {
        setSystemTime(close - 3000);
        frame(apple(200 - direction * 10));
        const before = stored();
        setSystemTime(close + 1000);
        const result = frame(
          { ...apple(200 + direction * 30, close - 5000), changePercent: direction * 15 },
          { ...apple(200 + direction * 10, close - 1000), changePercent: direction * 8 },
          apple(200 - direction * 9, close - 500),
        );
        expect(fires).toHaveLength(1);
        expect(stored()).toBe(before);
        if (!move) expect(result).toMatchObject({ status: "triggered", lastCheckedPrice: 200 - direction * 9 });
      }, transport);
    });

    test(`${transport} preserves the eligible time when an equal pre-arming price arrives last`, () =>
      watchLevel({ ...createAlert("AAPL", "crosses", 200, "NASDAQ"), createdAt: close - 4000 }, (frame, fires) => {
        setSystemTime(close - 3000);
        frame(apple(190));
        setSystemTime(close + 1000);
        const result = frame(apple(210, close - 1000), apple(210, close - 5000));
        expect(fires).toHaveLength(1);
        expect(result.lastQuoteUpdatedAt).toBe(close - 1000);
      }, transport));

    test.each(["regular only", "extended"])(`${transport} excludes a pre-arming high when a post-market print follows (%s)`, session => {
      const rule = { ...createAlert("AAPL", "above", 200, "NASDAQ"),
        ...(session === "regular only" ? { regularHoursOnly: true as const } : {}), createdAt: close - 4000 };
      return watchLevel(rule, (frame, fires) => {
        setSystemTime(close - 3000);
        frame(apple(190));
        setSystemTime(close + 1000);
        frame(apple(230, close - 5000), apple(191, close - 500), afterClose());
        expect(fires).toHaveLength(0);
        frame(apple(230, close - 5000), apple(210, close - 300), apple(191, close - 100), afterClose());
        if (session === "extended") {
          // The first post-market price already advanced the extended rule past the regular high.
          expect(fires).toHaveLength(0);
          setSystemTime(close + 2000);
          frame({ ...afterClose(), postMarketPrice: 210 }, afterClose());
        }
        expect(fires).toHaveLength(1);
      }, transport);
    });

    test.each(["range", "single", "move", "before arming", "yesterday", "expired", "invalid", "wrong venue"] as const)(
      `${transport} replays regular ticks without a post-market print (%s)`, kind => {
        const move = kind === "move";
        const accepted = kind === "range" || kind === "single" || move;
        const rule = { ...createAlert("AAPL", "above", move ? 5 : 200, "NASDAQ"), regularHoursOnly: true as const, move, createdAt: close - 4000 };
        return watchLevel(rule, (frame, fires, stored) => {
          setSystemTime(close - 3000);
          frame(apple(190));
          const before = stored();
          expect(before?.price).toBe(190);
          setSystemTime(close + 1000);
          const crossing = { ...apple(210, close - 1000), changePercent: 8 };
          if (kind === "before arming") crossing.lastUpdated = close - 5000;
          if (kind === "yesterday") crossing.lastUpdated = thursday;
          if (kind === "expired") crossing.receivedAt = close - 100_000;
          if (kind === "invalid") crossing.lastUpdated = 0;
          if (kind === "wrong venue") crossing.tradingExchangeName = "TSX";
          const result = frame(crossing, ...(kind === "single" ? [] : [apple(191, close - 500)]));
          expect(fires).toHaveLength(accepted ? 1 : 0);
          expect(stored()).toBe(before);
          if (accepted && !move) expect(result).toMatchObject({
            status: "triggered", lastCheckedPrice: kind === "single" ? 210 : 191,
          });
        }, transport);
      });

    test.each([
      ["above", 190, 230, 210, 191],
      ["below", 210, 170, 190, 209],
    ] as const)(`${transport} preserves the fresh extremum for %s when a stale tick goes farther`,
      (condition, baseline, stale, crossing, final) =>
        watchLevel(createAlert("AAPL", condition, 200, "NASDAQ"), (frame, fires) => {
          expect(frame(apple(baseline)).lastCheckedPrice).toBe(baseline);
          const result = frame(apple(stale, thursday), apple(crossing), apple(final));
          expect(fires).toHaveLength(1);
          expect(result).toMatchObject({ status: "triggered", lastCheckedPrice: final });
        }, transport));

    test(`${transport} preserves a fresh extremum when a prior session print arrives last`, () =>
      watchLevel(createAlert("AAPL", "above", 200, "NASDAQ"), (frame, fires) => {
        frame(apple(190));
        const result = frame(apple(210), apple(191), apple(230, thursday));
        expect(fires).toHaveLength(1);
        expect(result).toMatchObject({ status: "triggered", lastCheckedPrice: 191 });
      }, transport));

    test.each(["latest", "same price", "high", "move", "yesterday", "expired receipt"] as const)(`${transport} regular replay at the US close boundary (%s)`, kind => {
      const move = kind === "move";
      const rejected = kind === "yesterday" || kind === "expired receipt";
      const rule = { ...createAlert("AAPL", "above", move ? 5 : 200, "NASDAQ"),
        regularHoursOnly: true as const, move, createdAt: thursday - 1000 };
      return watchLevel(rule, (frame, fires) => {
        setSystemTime(new Date(close - 3000));
        if (!rejected) frame(apple(190));
        setSystemTime(new Date(close + 1000));
        const crossing = { ...apple(210, kind === "yesterday" ? thursday : close - 1000), changePercent: 8 };
        if (kind === "expired receipt") crossing.receivedAt = close - 100_000;
        const retreat = kind === "high" || move ? [apple(191, close - 500)] : [];
        const post = afterClose();
        if (kind === "same price") post.postMarketPrice = crossing.price;
        const result = frame(crossing, ...retreat, post);
        expect(fires).toHaveLength(rejected ? 0 : 1);
        if (!move) expect(result.lastCheckedPrice).toBe(rejected ? undefined : kind === "high" ? 191 : 210);
      }, transport);
    });
  }

  test("regular replay at the close boundary requires a current receipt and a valid regular print time", () => {
    const now = close + 1000;
    const quote = { ...apple(191, close - 500), receivedAt: now };
    const tick = { price: 210, lastUpdated: close - 1000 };
    expect(streamedAlertQuote(quote, now)).toBeNull();
    expect(alertQuoteAtTick(quote, tick, now)?.price).toBe(210);
    for (const lastUpdated of [thursday, NaN, undefined, 0, close + 500]) {
      expect(alertQuoteAtTick(quote, { ...tick, lastUpdated }, now)).toBeNull();
    }
    expect(alertQuoteAtTick({ ...quote, receivedAt: now - 100_000 }, tick, now)).toBeNull();
  });

  test("a prior session frame neither fires nor supplies the first stream baseline", () =>
    watchLevel(createAlert("AAPL", "above", 200, "NASDAQ"), (frame, fires) => {
      const result = frame(apple(190, thursday), apple(210, thursday + 1));
      expect(fires).toHaveLength(0);
      expect(result.status).toBe("active");
      expect(result.lastCheckedPrice).toBeUndefined();
      expect(frame(apple(210)).status).toBe("triggered");
    }));

  test("a prior session high cannot trigger on replay under a fresh final print", () =>
    watchLevel(createAlert("AAPL", "above", 200, "NASDAQ"), (frame, fires) => {
      expect(frame(apple(190)).lastCheckedPrice).toBe(190);
      expect(frame(apple(210, thursday), apple(191)).status).toBe("active");
      expect(fires).toHaveLength(0);
      expect(frame(apple(210), apple(192)).status).toBe("triggered");
    }));

  test("a prior session touch cannot make the next fresh price look like a crossing", () =>
    watchLevel(createAlert("AAPL", "crosses", 200, "NASDAQ"), (frame, fires) => {
      expect(frame(apple(190)).lastCheckedPrice).toBe(190);
      expect(frame(apple(200, thursday), apple(191)).status).toBe("active");
      expect(fires).toHaveLength(0);
      expect(frame(apple(200), apple(192)).status).toBe("triggered");
    }));

  test("a streamed reading must be fresh for the session of its own print", () => {
    const latest = { ...apple(190), receivedAt: Date.now() };
    expect(streamedAlertQuote({ ...latest, lastUpdated: thursday })).toBeNull();
    expect(alertQuoteAtTick(latest, { price: 210, lastUpdated: thursday })).toBeNull();
    expect(alertQuoteAtTick(latest, { price: 210 })).toBeNull();
    expect(alertQuoteAtTick(latest, { price: 210, lastUpdated: Date.now() - 1000 })?.price).toBe(210);
  });

  const counter = (currency: string) => createTestQuote({
    symbol: "9001", exchangeName: "HKEX", currency, price: 612, delivery: "stream", marketState: "REGULAR",
  });
  const dollarLevel = () => ({ ...createAlert("9001", "above", 500, "HKEX"), listingCurrency: "USD" });

  test("a poll uses the first verified counter as its crossing baseline after restart", () =>
    profile(async ({ start, saved, fires }) => {
      const rule = createAlert("9001:HKEX", "crosses", 500);
      const read = () => deserializeAlerts(saved.get(ALERTS_KEY))[0]!;
      saved.set(ALERTS_KEY, serializeAlerts([rule]));
      for (const price of [390, 510]) {
        await start(() => ({ ...counter(""), price }));
        expect(read().lastCheckedPrice).toBeUndefined();
      }
      // An older device could have saved this price without its counter.
      const legacy = { ...rule, lastCheckedPrice: 390, lastQuoteExchange: "HKEX", lastQuoteUpdatedAt: Date.now() };
      saved.set(ALERTS_KEY, serializeAlerts([legacy]));
      expect(read().lastCheckedPrice).toBeUndefined();
      acceptAlertListing(legacy, counter("USD"));
      expect(legacy.lastCheckedPrice).toBeUndefined();
      expect(legacy.lastQuoteUpdatedAt).toBeUndefined();
      await start(() => ({ ...counter("USD"), price: 510 }));
      expect(read()).toMatchObject({ status: "active", lastCheckedPrice: 510, lastQuoteCurrency: "USD" });
      expect(fires).toHaveLength(0);
      await start(() => ({ ...counter("USD"), price: 390 }));
      expect(fires).toEqual([`price:${rule.id}`]);
    }));

  test("a stream uses the first verified counter as its crossing baseline", () =>
    watchLevel(createAlert("9001:HKEX", "crosses", 500), (frame, fires) => {
      for (const price of [390, 510, 390]) {
        expect(frame({ ...counter(""), price }).lastCheckedPrice).toBeUndefined();
      }
      expect(frame({ ...counter("USD"), price: 510 })).toMatchObject({
        status: "active", lastCheckedPrice: 510, lastQuoteCurrency: "USD",
      });
      expect(fires).toHaveLength(0);
      expect(frame({ ...counter("USD"), price: 390 }).status).toBe("triggered");
      expect(fires).toHaveLength(1);
    }));

  test.each([
    ["crosses", "single"], ["below", "single"], ["crosses", "delayed"], ["below", "delayed"],
  ] as const)("a retained final quote still delivers the first verified %s price (%s print)", (condition, sequence) =>
    profile(async ({ start, saved, fires }) => {
      const at = Date.parse("2026-12-04T03:00:00Z");
      const delayed = sequence === "delayed";
      setSystemTime(at + 2500);
      const rule = createAlert("9001:HKEX", condition, 500);
      const instrument = alertInstrument(rule);
      saved.set(ALERTS_KEY, serializeAlerts([rule]));
      const clock = createManualFrameDriver(100);
      let emit!: (quote: Quote) => void;
      const coordinator = new MarketDataCoordinator(createTestDataProvider({
        subscribeQuotes: ([target], onQuote) => {
          emit = quote => onQuote(target!, quote);
          return () => {};
        },
      }), { frames: new DataFrameScheduler(clock.driver) });
      setSharedMarketDataCoordinator(coordinator);
      try {
        setSystemTime(at + 4000);
        const snapshot = { ...counter("USD"), delivery: undefined, lastUpdated: at + 2000 };
        coordinator.primeCachedFinancials([{ instrument, financials: createTestFinancials({ quote: snapshot, profile: { sector: "Finance" } }) }]);
        const held = coordinator.getQuoteEntry(instrument);
        await start(() => { throw new Error("Polling unavailable"); });
        const key = buildQuoteKey(instrument);
        const frames = coordinator.followStreamFrames([key], () => {});
        emit({ ...counter("USD"), price: 390, lastUpdated: at + 4000 });
        if (delayed) emit({ ...counter("USD"), price: 510, lastUpdated: at + 2250 });
        emit({ ...counter(""), lastUpdated: at + 1000 });
        clock.advance(2500);
        expect(coordinator.getQuoteEntry(instrument)).toBe(held);
        const [frame] = frames.take().get(key)!;
        expect(frame?.quote).toBeNull();
        expect(frame?.range?.quote).toMatchObject({ price: delayed ? 510 : 390, currency: "USD" });
        if (delayed) expect(frame?.range?.prints?.map(print => print.price)).toEqual([390, 510]);
        expect(deserializeAlerts(saved.get(ALERTS_KEY))[0]).toMatchObject({
          lastCheckedPrice: 390, lastQuoteCurrency: "USD", lastQuoteUpdatedAt: at + 4000,
          status: condition === "crosses" ? "active" : "triggered",
        });
        expect(fires).toHaveLength(condition === "crosses" ? 0 : 1);
        setSystemTime(at + 5000);
        emit({ ...counter("USD"), price: 510 });
        clock.advance(2500);
        expect(fires).toEqual([`price:${rule.id}`]);
      } finally {
        setSharedMarketDataCoordinator(null);
        coordinator.destroy();
      }
    }));

  test("a mixed first frame seeds a crossing from the verified counter before a blank quote", () =>
    watchLevel(createAlert("9001:HKEX", "crosses", 500), (frame, fires) => {
      const first = frame({ ...counter("USD"), price: 390 }, counter(""));
      expect(first).toMatchObject({ status: "active", lastCheckedPrice: 390, lastQuoteCurrency: "USD", listingCurrency: "USD" });
      expect(fires).toHaveLength(0);
      expect(frame({ ...counter("USD"), price: 510 }).status).toBe("triggered");
      expect(fires).toHaveLength(1);
    }));

  test.each(["USD", "HKD"])("a mixed first frame skips earlier %s prices when seeding a crossing", currency =>
    watchLevel(createAlert("9001:HKEX", "crosses", 500), (frame, fires) => {
      const first = frame(counter(currency), { ...counter("USD"), price: 390 }, counter(""));
      expect(first).toMatchObject({ status: "active", lastCheckedPrice: 390, lastQuoteCurrency: "USD" });
      expect(fires).toHaveLength(0);
    }));

  test("a mixed first frame takes only the last eligible print before a delayed price and a blank quote", () => {
    const rule = createAlert("9001:HKEX", "crosses", 500);
    return watchLevel(rule, (frame, fires) => {
      const delayed = { ...counter("USD"), price: 510, lastUpdated: rule.createdAt - 1000 };
      const first = frame(counter("USD"), { ...counter("USD"), price: 390 }, delayed, counter(""));
      expect(first).toMatchObject({ status: "active", lastCheckedPrice: 390, lastQuoteCurrency: "USD" });
      expect(fires).toHaveLength(0);
      expect(frame({ ...counter("USD"), price: 510 }).status).toBe("triggered");
      expect(fires).toHaveLength(1);
    });
  });

  test.each(["coordinator", "desktop"] as const)("%s seeds from the last eligible counter across interleaved prints", transport => {
    const rule = createAlert("9001:HKEX", "crosses", 500);
    return watchLevel(rule, (frame, fires) => {
      const first = frame(
        { ...counter("USD"), price: 390 },
        { ...counter("HKD"), price: 610 },
        { ...counter("USD"), price: 510, lastUpdated: rule.createdAt - 1000 },
        counter(""),
      );
      expect(first).toMatchObject({ status: "active", lastCheckedPrice: 610, lastQuoteCurrency: "HKD", listingCurrency: "HKD" });
      expect(fires).toHaveLength(0);
      expect(frame({ ...counter("HKD"), price: 490 }).status).toBe("triggered");
      expect(fires).toEqual([`price:${rule.id}`]);
    }, transport);
  });

  test("desktop preserves arrival order when two mixed batches share a frame", () => {
    const rule = createAlert("9001:HKEX", "crosses", 500);
    return watchLevel(rule, (frame, fires) => {
      const receivedAt = Date.now() - 100;
      const first = frame(
        { ...counter("USD"), price: 380, receivedAt },
        { ...counter("HKD"), price: 600, receivedAt },
        { ...counter("USD"), price: 390, receivedAt },
        { ...counter("HKD"), price: 610 },
        { ...counter("USD"), price: 510, lastUpdated: rule.createdAt - 1000 },
        counter(""),
      );
      expect(first).toMatchObject({ status: "active", lastCheckedPrice: 610, listingCurrency: "HKD" });
      expect(fires).toHaveLength(0);
    }, "desktop");
  });

  test("a mixed first frame cannot seed a crossing from before arming", () => {
    const rule = createAlert("9001:HKEX", "crosses", 500);
    return watchLevel(rule, (frame, fires) => {
      const early = { ...counter("USD"), price: 390, lastUpdated: rule.createdAt - 1000 };
      expect(frame(early, counter("")).lastCheckedPrice).toBeUndefined();
      expect(frame({ ...counter("USD"), price: 510 }).status).toBe("active");
      expect(fires).toHaveLength(0);
    });
  });

  test.each([["AAPL", "NASDAQ"], ["80700", "HKEX"]])("a fixed counter on %s keeps a currency-less baseline", (symbol, exchange) =>
    watchLevel({ ...createAlert(symbol, "crosses", 500, exchange), lastCheckedPrice: 390 }, (frame, fires) => {
      expect(frame({ ...counter(""), symbol, exchangeName: exchange, price: 510 }).status).toBe("triggered");
      expect(fires).toHaveLength(1);
    }));

  test("an unverified counter cannot trigger a poll or replace a saved reading", () =>
    profile(async ({ start, saved, fires }) => {
      saved.set(ALERTS_KEY, serializeAlerts([{ ...dollarLevel(), lastCheckedPrice: 388 }]));
      await start(() => counter(""));
      expect(fires).toHaveLength(0);
      expect(deserializeAlerts(saved.get(ALERTS_KEY))[0]).toMatchObject({
        status: "active", listingCurrency: "USD", lastCheckedPrice: 388, lastCheckError: "Unverified currency",
      });
      await start(() => counter("USD"));
      expect(fires).toHaveLength(1);
    }));

  test.each(["price", "replay cutoff"])("a synced USD counter replaces the same arming's streamed HKD %s", field => {
    const start = Date.parse("2026-12-04T03:00:00Z");
    setSystemTime(start);
    const rule = { ...createAlert("9001:HKEX", "crosses", 500), armedAt: start };
    return watchLevel(rule, (frame, fires, _stored, replace) => {
      setSystemTime(start + 3000);
      expect(frame(counter("HKD"))).toMatchObject({ lastCheckedPrice: 612, lastQuoteCurrency: "HKD",
        lastQuoteUpdatedAt: start + 3000 });
      const synced = { ...rule, lastQuoteExchange: "HKEX", lastQuoteCurrency: "USD",
        lastCheckedAt: start + 1000, lastQuoteUpdatedAt: start + 1000 };
      setSystemTime(start + 4000);
      if (field === "price") {
        replace({ ...synced, listingCurrency: "USD", lastCheckedPrice: 388 });
        expect(frame({ ...counter("USD"), price: 390 })).toMatchObject({
          status: "active", lastCheckedPrice: 390, lastQuoteCurrency: "USD",
        });
        expect(fires).toHaveLength(0);
      } else {
        // Both baselines are above 500. Only the earlier USD print crosses.
        replace({ ...synced, exchange: "HKEX", lastCheckedPrice: 520 });
        const dip = { ...counter("USD"), price: 490, lastUpdated: start + 2000 };
        expect(frame(dip, { ...counter("USD"), price: 515 }).status).toBe("triggered");
        expect(fires).toHaveLength(1);
      }
    });
  });

  test("an unverified counter cannot trigger a stream or establish its baseline", () =>
    watchLevel(dollarLevel(), (frame, fires) => {
      const result = frame(counter(""));
      expect(fires).toHaveLength(0);
      expect(result).toMatchObject({ status: "active", listingCurrency: "USD", lastCheckError: "Unverified currency" });
      expect(formatQuoteChecked(result)).toBe("Unverified currency");
      expect(result.lastCheckedPrice).toBeUndefined();
      expect(frame(counter("USD")).status).toBe("triggered");
    }));

  test("a stream frame never replays a conflicting tick under the newest quote's currency", () =>
    profile(async ({ start, saved, fires }) => {
      const rule = { ...createAlert("0700", "crosses", 500, "HKEX"), lastCheckedPrice: 388, lastQuoteCurrency: "HKD" };
      saved.set(ALERTS_KEY, serializeAlerts([rule]));
      const tick = (price: number, currency: string) => createTestQuote({
        symbol: "0700", currency, price, exchangeName: "HKEX", delivery: "stream", marketState: "REGULAR",
      });
      const clock = createManualFrameDriver(100);
      let emit: (quote: Quote) => void;
      const provider = createTestDataProvider({
        subscribeQuotes: ([target], onQuote) => {
          emit = quote => onQuote(target!, quote);
          return () => {};
        },
      });
      const coordinator = new MarketDataCoordinator(provider, { frames: new DataFrameScheduler(clock.driver) });
      setSharedMarketDataCoordinator(coordinator);
      try {
        await start(() => tick(388, "HKD"));
        const frame = (...quotes: Quote[]) => {
          quotes.forEach(emit);
          clock.advance(2500);
          return deserializeAlerts(saved.get(ALERTS_KEY))[0]!;
        };
        frame(tick(388, "HKD"));
        expect(frame(tick(612, "CNY"))).toMatchObject({ status: "active", lastCheckedPrice: 388,
          lastQuoteCurrency: "HKD", lastCheckError: expect.stringContaining("CNY") });
        expect(frame(tick(612, "CNY"), tick(390, "HKD")).status).toBe("active");
        const route = { ...tick(612, "HKD"), listingExchangeName: "HKEX", exchangeName: "SZSE" };
        expect(frame(route, { ...route, price: 390, routingExchangeName: "SZSE" }).status).toBe("active");
        expect(frame(route)).toMatchObject({ status: "active", lastCheckError: "Wrong venue: SZSE" });
        expect(frame(tick(388, "HKD"), tick(353, "CNY"))).toMatchObject({
          status: "active", lastQuoteCurrency: "HKD", lastCheckedPrice: 388, lastCheckError: "Wrong currency: CNY",
        });
        expect(frame(tick(612, "HKD"), tick(353, "CNY"), tick(390, "HKD"))).toMatchObject({
          status: "triggered", lastQuoteCurrency: "HKD", lastCheckedPrice: 390,
        });
        frame(tick(630, "HKD"));
        expect(fires).toHaveLength(1);
      } finally {
        setSharedMarketDataCoordinator(null);
        coordinator.destroy();
      }
    }));

  test.each([
    ["VOD", "GBP", "NASDAQ", "USD"],
    ["VOD", "GBP", "NASDAQ", ""],
    ["0700", "CNY", "HKEX", "HKD"],
    ["80700", "HKD", "HKEX", ""],
  ] as const)("a restart ignores an incompatible legacy venue for %s pinned to %s (%s, %j)", (symbol, listingCurrency, lastQuoteExchange, currency) =>
    profile(async ({ start, saved, fires }) => {
      const rule = { ...createAlert(symbol, "above", 0.8), listingCurrency, lastQuoteExchange };
      saved.set(ALERTS_KEY, serializeAlerts([rule]));
      const requested: string[] = [];
      await start((ticker, exchange) => {
        requested.push(exchange);
        return createTestQuote({ symbol: ticker, exchangeName: lastQuoteExchange, currency, price: 1 });
      });
      expect(fires).toHaveLength(0);
      expect(requested).toEqual([""]);
      const read = () => deserializeAlerts(saved.get(ALERTS_KEY))[0]!;
      expect(read()).toMatchObject({ status: "active", listingCurrency });
      expect(read().exchange).toBeUndefined();
      expect(read().lastCheckedPrice).toBeUndefined();
      if (symbol === "VOD") {
        await start(() => createTestQuote({ symbol, exchangeName: "LSE", currency: "GBP", price: 1 }));
        expect(read()).toMatchObject({ status: "triggered", exchange: "LSE", listingCurrency: "GBP" });
        expect(fires).toHaveLength(1);
      }
    }));

  test("a restart ignores a Toronto CAD reading on a US dollar alert", () =>
    profile(async ({ start, saved, fires }) => {
      const rule = { ...createAlert("RY", "above", 100), listingCurrency: "USD",
        lastQuoteExchange: "TSX", lastQuoteCurrency: "CAD", lastCheckedPrice: 140 };
      expect(moveRuleOnly({ ...rule, move: true }).exchange).toBeUndefined();
      expect(alertVenue({ ...rule, exchange: "TSX" })).toBe("TSX");
      saved.set(ALERTS_KEY, serializeAlerts([rule]));
      const requests: string[] = [];
      await start((symbol, exchange) => {
        requests.push(exchange);
        return createTestQuote({ symbol, exchangeName: "NYSE", currency: "USD", price: 105 });
      });
      expect(requests).toEqual([""]);
      expect(fires).toHaveLength(1);
      expect(deserializeAlerts(saved.get(ALERTS_KEY))[0]).toMatchObject({
        status: "triggered", exchange: "NYSE", listingCurrency: "USD", lastQuoteCurrency: "USD", lastCheckedPrice: 105,
      });
    }));

  test("the first verified London poll replaces an unqualified dollar reading before pinning", () =>
    profile(async ({ start, saved, fires }) => {
      const legacy = { ...createAlert("VOD", "crosses", 0.8), lastQuoteCurrency: "USD", lastCheckedPrice: 1 };
      saved.set(ALERTS_KEY, serializeAlerts([legacy]));
      const poll = (price: number) => start(() => createTestQuote({ symbol: "VOD", exchangeName: "LSE", currency: "GBP", price }));
      await poll(0.7);
      expect(deserializeAlerts(saved.get(ALERTS_KEY))[0]).toMatchObject({
        exchange: "LSE", listingCurrency: "GBP", lastQuoteCurrency: "GBP", lastCheckedPrice: 0.7, status: "active",
      });
      await poll(1);
      expect(fires).toHaveLength(1);
    }));

  test("a legacy London level rejects a dollar quote before pinning and accepts pence", () =>
    profile(async ({ start, saved, fires }) => {
      const rule = { ...createAlert("VOD", "above", 0.8, "LSE"), lastQuoteCurrency: "GBP", lastCheckedPrice: 0.7 };
      saved.set(ALERTS_KEY, serializeAlerts([rule]));
      const read = () => deserializeAlerts(saved.get(ALERTS_KEY))[0]!;
      const check = (currency: string) => start(() => createTestQuote({ symbol: "VOD", exchangeName: "XLON", currency, price: 1 }));
      await check("USD");
      expect(read()).toMatchObject({ status: "active", lastQuoteCurrency: "GBP", lastCheckedPrice: 0.7, lastCheckError: "Wrong currency: USD" });
      expect(read().listingCurrency).not.toBe("USD");
      expect(fires).toHaveLength(0);
      await check("GBX");
      expect(read()).toMatchObject({ status: "triggered", listingCurrency: "GBP" });
      expect(fires).toHaveLength(1);
    }));

  test("a quote without currency cannot promote an incompatible old venue's unit", () =>
    profile(async ({ start, saved, fires }) => {
      const rule = { ...createAlert("VOD", "above", 0.8, "LSE"), lastQuoteExchange: "NASDAQ", lastQuoteCurrency: "USD", lastCheckedPrice: 0.7 };
      saved.set(ALERTS_KEY, serializeAlerts([rule]));
      const check = (currency: string, price: number) => start(() => createTestQuote({ symbol: "VOD", exchangeName: "LSE", currency, price }));
      await check("", 0.75);
      expect(deserializeAlerts(saved.get(ALERTS_KEY))[0]?.lastQuoteCurrency).toBeUndefined();
      await check("GBP", 1);
      expect(fires).toHaveLength(1);
    }));

  test("a saved index publisher reading remains the baseline across a restart", () =>
    profile(async ({ start, saved, fires }) => {
      saved.set(ALERTS_KEY, serializeAlerts([createAlert("^VIX", "crosses", 20, "CXI")]));
      const answer = (price: number) => createTestQuote({ symbol: "^VIX", exchangeName: "CBOE INDICES", currency: "USD", price });
      await start(() => answer(18));
      expect(deserializeAlerts(saved.get(ALERTS_KEY))[0]).toMatchObject({ lastQuoteExchange: "CBOE INDICES", lastCheckedPrice: 18 });
      await start(() => answer(21));
      expect(fires).toHaveLength(1);
    }));

  test("legacy HKEX levels keep the counter currency even when the code permits several units", () =>
    profile(async ({ start, saved, fires }) => {
      const rule = { ...createAlert("9001", "above", 500, "HKEX"), lastCheckedPrice: 388, lastQuoteCurrency: "USD" };
      const read = () => deserializeAlerts(saved.get(ALERTS_KEY))[0]!;
      saved.set(ALERTS_KEY, serializeAlerts([rule]));
      const check = (currency: string) => start(() => createTestQuote({ symbol: "9001", exchangeName: "HKEX", price: 612, currency }));
      await check("HKD");
      expect(read()).toMatchObject({ status: "active", lastCheckedPrice: 388, lastQuoteCurrency: "USD", lastCheckError: "Wrong currency: HKD" });
      expect(read().listingCurrency).not.toBe("HKD");
      expect(fires).toHaveLength(0);
      await check("USD");
      expect(read()).toMatchObject({ status: "triggered", lastCheckedPrice: 612, listingCurrency: "USD" });
      expect(fires).toHaveLength(1);
    }));

  test("a rule without a venue waits for a verified answer and forgets an unverified crossing baseline", () =>
    profile(async ({ start, saved }) => {
      const rule = { ...createAlert("000001", "crosses", 3400), lastCheckedPrice: 3200 };
      saved.set(ALERTS_KEY, serializeAlerts([rule]));
      const read = () => deserializeAlerts(saved.get(ALERTS_KEY))[0]!;
      const answer = createTestQuote({ symbol: "000001", currency: "CNY", price: 3550 });
      await start(() => answer);
      expect(read()).toMatchObject({ status: "active", lastCheckedPrice: 3200, lastCheckError: "Unverified listing" });
      await start(() => ({ ...answer, exchangeName: "SSE" }));
      expect(read()).toMatchObject({ status: "active", lastCheckedPrice: 3550, exchange: "SSE" });
      await start(() => ({ ...answer, exchangeName: "SSE", price: 3300 }));
      expect(read().status).toBe("triggered");
    }));

  test.each([
    ["AAPL", "NASDAQ", "GBP", "USD"], ["EURUSD=X", "CCY", "EUR", "USD"],
    ["0700", "HKEX", "CNY", "HKD"], ["80700", "HKEX", "HKD", "CNY"],
  ] as const)("a restart keeps the threshold unit when %s is pinned to an incompatible %s listing", (symbol, exchange, listingCurrency, valid) =>
    profile(async ({ start, saved, fires }) => {
      const rule = { ...createAlert(symbol, "above", 100, exchange), listingCurrency };
      saved.set(ALERTS_KEY, serializeAlerts([rule]));
      for (const currency of [valid, "", listingCurrency]) {
        const quote = createTestQuote({ symbol, exchangeName: exchange, currency, price: 110, marketState: "REGULAR" });
        await start(() => quote);
        expect(fires).toHaveLength(0);
        const restored = deserializeAlerts(saved.get(ALERTS_KEY))[0]!;
        expect(restored).toMatchObject({ status: "active", listingCurrency, targetPrice: 100 });
        expect(restored.lastCheckedPrice).toBeUndefined();
        expect(alertQuoteError(rule, quote)).not.toBeNull();
        expect(conflictingAlertReading(rule, exchange, currency)).toBe(true);
      }
      expect(sameLevelListing(rule, { symbol, exchange })).toBe(false);
      expect(moveRuleOnly({ ...rule, move: true }).listingCurrency).toBe(listingCurrency);
      const [trigger] = deserializeAlerts(serializeAlerts([{ ...rule, status: "triggered", lastCheckedPrice: 110 }]));
      expect(trigger).toMatchObject({ status: "active", listingCurrency });
      expect(trigger?.lastCheckedPrice).toBeUndefined();
    }));

  test("a rejected counter quote cannot fire or supply a baseline, even in a move batch", () =>
    profile(async ({ start, saved, fires }) => {
      const price = { ...createAlert("0700", "crosses", 500, "HKEX"), lastCheckedPrice: 388, lastQuoteCurrency: "HKD" };
      const move = { ...createAlert("80700", "above", 5, "HKEX"), move: true };
      saved.set(ALERTS_KEY, serializeAlerts([price]));
      saved.set(MOVE_ALERTS_KEY, serializeAlerts([move]));
      const read = () => deserializeAlerts(saved.get(ALERTS_KEY))[0]!;
      const answer = (symbol: string, currency: string, value = 612) => createTestQuote({
        symbol, currency, price: value, exchangeName: "HKEX", changePercent: 8, marketState: "REGULAR", changeSessionDate: "2026-11-20",
      });
      await start(symbol => answer(symbol, symbol === "0700" ? "CNY" : "HKD", 353));
      expect(read()).toMatchObject({ status: "active", lastCheckedPrice: 388, lastQuoteCurrency: "HKD" });
      await start(symbol => answer(symbol, symbol === "0700" ? "CNY" : "HKD"));
      expect(read()).toMatchObject({ status: "active", lastCheckedPrice: 388, lastQuoteCurrency: "HKD", lastCheckError: expect.stringContaining("CNY") });
      expect(fires).toEqual([]);
      await start(symbol => answer(symbol, symbol === "0700" ? "HKD" : "CNY"));
      expect(read().status).toBe("triggered");
      expect(fires).toHaveLength(2);
      await start(symbol => answer(symbol, symbol === "0700" ? "HKD" : "CNY"));
      expect(fires).toHaveLength(2);
      saved.set(ALERTS_KEY, serializeAlerts([{ ...price, lastCheckedPrice: 353, lastQuoteCurrency: "CNY" }]));
      await start(symbol => answer(symbol, symbol === "0700" ? "HKD" : "CNY"));
      expect(read()).toMatchObject({ status: "active", lastCheckedPrice: 612, lastQuoteCurrency: "HKD", listingCurrency: "HKD" });
      await start(symbol => answer(symbol, symbol === "0700" ? "HKD" : "CNY", 388));
      expect(read().status).toBe("triggered");
    }));
});

test.each([
  ["OR", "EURONEXT", "EPA", "AMS", "EUR"], ["247540", "KRX", "KOSDAQ", "KRX", "KRW"],
  ["^N225", "TSE", "JPX", "TSX", "JPY"],
] as const)("only the quote's own board can settle %s on %s", (bare, label, exchange, other, currency) => {
  const symbol = `${bare}:${label}`;
  const rule = { symbol, exchange };
  const quote = createTestQuote({ symbol, exchangeName: label, currency });
  for (const concrete of [{ listingExchangeName: exchange }, { exchangeName: exchange }, { tradingExchangeName: exchange }]) {
    const resolved = { ...quote, ...concrete };
    expect(quoteVenue(resolved)).toBe(exchange);
    expect(alertQuoteError(rule, resolved)).toBeNull();
    expect(alertQuoteError({ symbol: bare, exchange: other }, resolved)).not.toBeNull();
  }
  expect(alertVenue({ symbol })).toBe("");
  expect(alertQuoteError({ symbol }, { ...quote, listingExchangeName: exchange })).not.toBeNull();
  for (const ambiguous of [quote, { ...quote, exchangeName: undefined }, { ...quote, symbol: bare }]) {
    expect(quoteVenue(ambiguous)).toBe("");
    expect(alertQuoteError(rule, ambiguous)).toBe("Unverified listing");
    expect(alertQuoteError({ symbol: bare, exchange: other }, ambiguous)).not.toBeNull();
  }
  expect(alertQuoteError(rule, { ...quote, listingExchangeName: exchange, exchangeName: "LSE" })).not.toBeNull();
  if (label === "EURONEXT") {
    expect(alertQuoteError(rule, { ...quote, listingExchangeName: exchange, exchangeName: "AMS" })).not.toBeNull();
  }
  expect(alertQuoteError({ symbol: bare, exchange: "LSE" }, { ...quote, symbol: bare, listingExchangeName: "LSE" })).not.toBeNull();
  expect(alertVenue({ symbol, lastQuoteExchange: "JPX", lastQuoteCurrency: "USD" })).toBe("");
});

test("matching shared labels still need a board to create a chart level", () => {
  const rule = { symbol: "OR:EURONEXT" };
  expect(sameLevelListing(rule, rule)).toBe(true);
  const target = { ...rule, listingCurrency: "EUR" };
  const added = addLevelAlert("[]", target, 100, 90);
  expect(added).toEqual({ error: "Unverified listing" });
});

test.each(["AIR", "AIR:EURONEXT"])("a shared price reading for %s needs a verified board on restart", symbol => {
  const rule = { ...createAlert(symbol, "crosses", 100, symbol === "AIR" ? "EURONEXT" : undefined), armedAt: 1 };
  const active = { ...rule, lastCheckedPrice: 90, lastCheckedAt: 2, lastQuoteCurrency: "EUR" };
  const fired = { ...active, status: "triggered" as const, triggeredAt: 3, lastCheckedPrice: 110 };
  for (const reading of [active, fired]) {
    expect(deserializeAlerts(serializeAlerts([reading]))).toEqual([rule]);
    const verified = { ...reading, lastQuoteExchange: "EPA" };
    expect(deserializeAlerts(serializeAlerts([verified]))).toEqual([verified]);
  }
});

test("a currency pin survives an unresolved shared label without retaining its baseline", () => {
  const rule = { ...createAlert("OR:EURONEXT", "crosses", 100), listingCurrency: "EUR" };
  expect(verifiedAlertReading<AlertRule>({ ...rule, lastCheckedPrice: 90, lastQuoteCurrency: "EUR" })).toEqual(rule);
  expect(conflictingAlertReading(rule, undefined, "EUR")).toBe(false);
  expect(conflictingAlertReading(rule, "EURONEXT", "EUR")).toBe(true);
  expect(conflictingAlertReading(rule, "LSE", "GBP")).toBe(true);
});

test("watchlist and typed moves retain a shared exchange before quote verification", async () => {
  const config = { ...createDefaultConfig("/tmp/alerts-test"), watchlists: [{ name: "Book", id: "book" }] };
  const metadata = { ticker: "AIR", exchange: "EURONEXT", watchlists: ["book"] };
  const { context } = createTestCliContext({
    config, store: { loadAllTickers: async () => [{ metadata }] },
    dataProvider: createTestDataProvider({ getQuotesBatch: async targets => targets.map(target => ({
      target, quote: createTestQuote({ symbol: "AIR", exchangeName: "NYSE", currency: "USD" }),
    })) }),
  });
  const market = await context.initMarketData();
  const { listings } = await watchlistListings(market, "Book", context.fail);
  expect(listings[0]?.exchange).toBe("EURONEXT");
  const entries = await quoteSavedListings(market, listings);
  const typed = await quoteTypedSymbols(["AIR"], async () => ({
    listing: { key: "AIR", exchange: "EURONEXT" }, notes: [],
    quote: createTestQuote({ symbol: "AIR", exchangeName: "AMS", currency: "EUR" }),
  }));
  expect(typed[0]?.listing?.exchange).toBe("EURONEXT");
  const plan = planMoveAlerts({ kind: "move", symbols: [], condition: "above", percent: 5 }, entries, []);
  expect(plan.added).toHaveLength(0);
  expect(plan.failed[0]?.error).toContain("NYSE");
});

test("a bare level cannot satisfy a new Paris level", () => {
  const bare = addLevelAlert("[]", { symbol: "AIR" }, 100, null);
  if ("error" in bare) throw new Error(bare.error);
  const target = { symbol: "AIR", exchange: "EPA" };
  for (const add of [
    (json: string) => addLevelAlert(json, target, 100, null),
    (json: string) => addChartLevelAlert(json, { target, unit: "", lastPrice: null }, 100, []),
  ]) {
    const result = add(bare.json);
    if ("error" in result) throw new Error(result.error);
    expect(result.created).toBe(true);
    expect(result.alert).toMatchObject(target);
    expect(deserializeAlerts(result.json)).toHaveLength(2);
    expect(alertQuoteError(result.alert, createTestQuote({ symbol: "AIR", exchangeName: "NYSE", currency: "USD" }))).toContain("NYSE");
    expect(add(result.json)).toMatchObject({ created: false, alert: target });
    expect(sameLevelRule(bare.alert, result.alert)).toBe(false);
  }
});

test("a bare move cannot satisfy a bulk add for a specific venue", () => {
  const bare = { ...createAlert("AIR", "above", 5), move: true as const };
  const listing = { symbol: "AIR", exchange: "EPA" };
  const quote = createTestQuote({ symbol: "AIR", exchangeName: "EPA", currency: "EUR" });
  const plan = planMoveAlerts({ kind: "move", symbols: ["AIR"], condition: "above", percent: 5 },
    [{ input: "AIR", listing, quote }], [bare]);
  expect(plan.added[0]).toMatchObject(listing);
  expect(plan.existing).toEqual([]);
});

test.each(["AIR:EURONEXT", "AIR:EPA"])("chart levels for %s reject ambiguous counter units in either cache order", symbol => {
  const eur = createTestQuote({ symbol: "AIR", listingExchangeName: "EPA", exchangeName: "EURONEXT",
    currency: "EUR", marketState: "REGULAR", price: 90 });
  const usd = { ...eur, currency: "USD", price: 110 };
  const chart = { target: { symbol }, unit: "", lastPrice: null };
  for (const cached of [[eur, usd], [usd, eur]]) {
    expect(addChartLevelAlert("[]", chart, 100, cached)).toEqual({ error: "Unverified listing" });
    expect(addChartLevelAlert("[]", { ...chart, unit: "EUR" }, 100, cached)).toMatchObject({
      alert: { exchange: "EPA", listingCurrency: "EUR", condition: "above" },
    });
    expect(addChartLevelAlert("[]", { ...chart, unit: "USD" }, 100, cached)).toMatchObject({
      alert: { exchange: "EPA", listingCurrency: "USD", condition: "below" },
    });
  }
  expect(addChartLevelAlert("[]", chart, 100, [{ ...usd, stale: true }, eur])).toMatchObject({
    alert: { exchange: "EPA", listingCurrency: "EUR", condition: "above" },
  });
});

test.each(["AIR", "AIR:EURONEXT"])("a shared chart level for %s needs one verified board", symbol => {
  const target = { symbol, exchange: symbol === "AIR" ? "EURONEXT" : undefined };
  const chart = { target, unit: "", lastPrice: null };
  const bare = addLevelAlert("[]", { symbol: "AIR" }, 100, null);
  if ("error" in bare) throw new Error(bare.error);
  const wrong = createTestQuote({ symbol: "AIR", exchangeName: "NYSE", currency: "USD" });
  const paris = createTestQuote({ symbol: "AIR", exchangeName: "EURONEXT", listingExchangeName: "EPA",
    currency: "EUR", marketState: "REGULAR", price: 90 });
  const amsterdam = { ...paris, listingExchangeName: "AMS" };
  const error = { error: "Unverified listing" };
  expect(addLevelAlert(bare.json, target, 100, null)).toEqual(error);
  for (const cached of [[], [wrong], [{ ...paris, symbol: "OR" }], [{ ...paris, listingExchangeName: undefined }],
    [{ ...paris, stale: true }], [paris, amsterdam]]) {
    expect(addChartLevelAlert(bare.json, chart, 100, cached)).toEqual(error);
  }
  expect(addChartLevelAlert(bare.json, { ...chart, unit: "USD" }, 100, [paris])).toEqual(error);
  const result = addChartLevelAlert(bare.json, chart, 100, [wrong, paris]);
  if ("error" in result) throw new Error(result.error);
  expect(result).toMatchObject({ created: true, alert: { symbol, exchange: "EPA", listingCurrency: "EUR" } });
  const rules = deserializeAlerts(result.json);
  expect(rules).toHaveLength(2);
  const saved = rules[1];
  if (!saved) throw new Error("Missing Paris alert");
  expect(alertQuoteError(saved, paris)).toBeNull();
  expect(alertQuoteError(saved, wrong)).toContain("NYSE");
  expect(alertQuoteError(saved, amsterdam)).toContain("AMS");
  expect(addChartLevelAlert(result.json, chart, 100, [paris])).toMatchObject({ created: false });
});

test.each(["OR.L:EPA", "OR.L:EURONEXT"])("a contradictory ticker clears a trigger on restart for %s", symbol => {
  const rule = { ...createAlert(symbol, "above", 100), status: "triggered" as const, triggeredAt: 1, lastCheckedPrice: 120 };
  for (const metadata of [{ lastQuoteExchange: "EPA", lastQuoteCurrency: "EUR" }, { lastQuoteCurrency: "EUR" }, {}]) {
    const saved = { ...rule, ...metadata };
    expect(conflictingAlertReading(saved, saved.lastQuoteExchange, saved.lastQuoteCurrency)).toBe(true);
    const [restored] = deserializeAlerts(serializeAlerts([saved]));
    expect(restored?.status).toBe("active");
    expect(restored?.lastCheckedPrice).toBeUndefined();
    expect(restored?.triggeredAt).toBeUndefined();
    if (restored) {
      for (const exchangeName of ["EPA", "LSE"]) {
        expect(alertQuoteError(restored, createTestQuote({ symbol: "OR.L", exchangeName, currency: "EUR" }))).not.toBeNull();
      }
    }
  }
});

test.each(["AIR", "AIR:EURONEXT"])("move restart requires a board for a shared listing on %s", symbol => {
  const now = Date.now(), day = "2026-11-20";
  const rule = { ...createAlert(symbol, "above", 5, symbol === "AIR" ? "EURONEXT" : undefined), move: true };
  const check: MoveCheck = { armedAt: rule.createdAt, checkedAt: now, percent: 8, currency: "EUR",
    fired: true, firedAt: now, session: "2026-11-19" };
  const restore = (fields: Partial<MoveCheck>, moveDay = day) => {
    const [restored] = withMoveChecks([{ ...rule, moveDay }], { [rule.id]: { ...check, ...fields } });
    if (!restored) throw new Error("Missing move rule");
    return restored;
  };
  for (const fields of [{}, { day }, { exchange: "EURONEXT" }, { exchange: "SMART" }, { exchange: "NYSE" }]) {
    expect(restore(fields)).toEqual(moveRuleOnly(rule));
    expect(restore(fields, "2026-11-23").moveDay).toBe("2026-11-23");
  }
  expect(restore({ exchange: "EPA" })).toMatchObject({ status: "triggered", exchange: "EPA", moveDay: day });
  const tick = createTestQuote({ symbol: "AIR", exchangeName: "EPA", currency: "EUR", price: 120,
    changePercent: 8, marketState: "REGULAR", changeSessionDate: day });
  expect(judgeMove({ ...restore({}), exchange: "EPA" }, tick, now).fired).toBe(true);
});

test("a shared exchange survives move restart and rejects another board's check", () => {
  const rule = { ...createAlert("AIR", "above", 5, "EURONEXT"), move: true };
  const saved = moveRuleOnly(rule);
  expect(saved.exchange).toBe("EURONEXT");
  const check: MoveCheck = { armedAt: rule.createdAt, checkedAt: rule.createdAt, percent: 8, fired: true };
  const restore = (exchange: string, currency: string) =>
    withMoveChecks([saved], { [rule.id]: { ...check, exchange, currency } })[0];
  expect(restore("NYSE", "USD")).toEqual(saved);
  const paris = restore("EPA", "EUR");
  expect(paris).toMatchObject({ status: "triggered", exchange: "EPA", lastQuoteExchange: "EPA" });
  expect(moveRuleOnly({ ...rule, lastQuoteExchange: "EPA", lastQuoteCurrency: "EUR" }).exchange).toBe("EPA");
  const korean = { ...rule, symbol: "247540.KQ:KRX", exchange: "KRX" };
  expect(withMoveChecks([korean], { [rule.id]: { ...check, exchange: "KOSDAQ", currency: "KRW" } })[0])
    .toMatchObject({ status: "triggered", exchange: "KOSDAQ" });
});

test("editing and rearming keep a shared exchange until a concrete board is known", () => {
  const rule = createAlert("AIR", "above", 100, "EURONEXT");
  const quote = createTestQuote({ symbol: "AIR", exchangeName: "NYSE", currency: "USD" });
  for (const edited of [editAlert(rule, "AIR", "below", 90), rearmAlert(rule)]) {
    expect(edited.exchange).toBe("EURONEXT");
    expect(alertQuoteError(edited, quote)).toContain("NYSE");
  }
  expect(editAlert(rule, "AIR:EPA", "above", 110).exchange).toBe("EPA");
  expect(rearmAlert({ ...rule, lastQuoteExchange: "EPA", lastQuoteCurrency: "EUR" }).exchange).toBe("EPA");
  expect(editAlert(rule, "IBM", "above", 110).exchange).toBeUndefined();
});

test.each(["OR:LSE", "OR.L"])("a stale shared exchange cannot hide the listing in %s", symbol => {
  const rule = { ...createAlert(symbol, "above", 100, "EURONEXT"), lastQuoteExchange: "EPA", lastQuoteCurrency: "EUR",
    status: "triggered" as const, lastCheckedPrice: 120, triggeredAt: 1 };
  const restored = verifiedAlertReading(rule);
  expect(restored).toMatchObject({ exchange: "LSE", status: "active" });
  expect(restored.lastCheckedPrice).toBeUndefined();
  expect(restored.lastQuoteExchange).toBeUndefined();
  expect(alertQuoteError(restored, createTestQuote({ symbol: "OR", exchangeName: "LSE", currency: "GBP" }))).toBeNull();
});

test("incompatible boards within the ticker or against its shared qualifier stay blocked", () => {
  for (const symbol of ["OR:EURONEXT", "OR.L:EURONEXT", "OR.L:EPA"]) {
    const rule = verifiedAlertReading(createAlert(symbol, "above", 100, "LSE"));
    expect(alertVenue(rule)).toBe("");
    expect(alertQuoteError(rule, createTestQuote({ symbol: "OR.L", exchangeName: "LSE", currency: "GBP" }))).not.toBeNull();
  }
});

test("a saved shared label must include the board named by the ticker", () => {
  const check = (symbol: string) => conflictingAlertExchange({ symbol, exchange: "EURONEXT" });
  expect(check("OR:LSE")).toBe(true);
  expect(check("OR.L")).toBe(true);
  expect(check("OR:EPA")).toBe(false);
  expect(check("OR.PA")).toBe(false);
  expect(check("OR")).toBe(false);
});

test("a shared exchange field on a bare ticker needs compatible saved evidence", () => {
  const rule = { symbol: "OR", exchange: "EURONEXT" };
  expect(alertVenue(rule)).toBe("");
  expect(alertVenue({ ...rule, lastQuoteExchange: "EPA", lastQuoteCurrency: "EUR" })).toBe("EPA");
  expect(alertVenue({ ...rule, lastQuoteExchange: "LSE", lastQuoteCurrency: "GBP" })).toBe("");
  expect(alertVenue({ symbol: "247540:KRX", lastQuoteExchange: "KOSDAQ", lastQuoteCurrency: "USD" })).toBe("");
});

test("a concrete Korean listing can verify the main board", () => {
  const quote = createTestQuote({ symbol: "005930", listingExchangeName: "KRX", currency: "KRW" });
  for (const symbol of ["005930", "005930:KRX"]) {
    const rule = { ...createAlert(symbol, "crosses", 100, "KRX"), lastQuoteExchange: "KOSDAQ",
      lastQuoteCurrency: "KRW", lastCheckedPrice: 90 };
    expect(alertVenue(rule)).toBe("KRX");
    expect(conflictingAlertReading(rule, "KOSDAQ", "KRW")).toBe(true);
    const restored = verifiedAlertReading(rule);
    expect(restored.lastCheckedPrice).toBeUndefined();
    expect(restored.lastQuoteExchange).toBeUndefined();
    expect(alertQuoteError(rule, quote)).toBeNull();
    expect(alertQuoteError(rule, { ...quote, listingExchangeName: "KOSDAQ" })).not.toBeNull();
    expect(withMoveChecks([{ ...rule, move: true }], {
      [rule.id]: { armedAt: rule.createdAt, checkedAt: rule.createdAt, exchange: "KOSDAQ", currency: "KRW", fired: true },
    })[0]?.status).toBe("active");
  }
  const kospi = { ...createAlert("005930.KS:KRX", "above", 100, "KRX"),
    lastQuoteExchange: "KOSDAQ", lastQuoteCurrency: "KRW", lastCheckedPrice: 110 };
  expect(alertVenue(kospi)).toBe("KRX");
  expect(verifiedAlertReading(kospi).lastCheckedPrice).toBeUndefined();
  const wrongUnit = { ...createAlert("247540:KRX", "above", 100, "KRX"),
    lastQuoteExchange: "KOSDAQ", lastQuoteCurrency: "USD", lastCheckedPrice: 110 };
  expect(verifiedAlertReading(wrongUnit).lastCheckedPrice).toBeUndefined();
});

test("only a compatible last quote can supply a missing alert venue", () => {
  const rule = { ...createAlert("VOD", "above", 0.8), listingCurrency: "GBP", lastQuoteExchange: "NASDAQ" };
  expect(alertVenue(rule)).toBe("");
  expect(moveRuleOnly({ ...rule, move: true }).exchange).toBeUndefined();
  expect(moveRuleOnly({ ...rule, move: true }).listingCurrency).toBe("GBP");
  expect(alertVenue({ ...rule, lastQuoteExchange: "XLON" })).toBe("LSE");
  expect(alertVenue({ ...rule, lastQuoteExchange: "XLON", lastQuoteCurrency: "GBX" })).toBe("LSE");
  for (const pinned of [{ exchange: "NASDAQ" }, { symbol: "VOD:NASDAQ" }]) {
    expect(alertVenue({ ...rule, ...pinned })).toBe("NASDAQ");
  }
  expect(alertVenue({ ...rule, symbol: "VOD.L" })).toBe("LSE");
  expect(alertVenue({ symbol: "0700", listingCurrency: "HKD", lastQuoteExchange: "HKEX" })).toBe("HKEX");
});

test("a currency-only alert rejects quotes and saved readings from an incompatible fixed-currency venue", () => {
  const rule = { symbol: "VOD", listingCurrency: "GBP" };
  const us = createTestQuote({ symbol: "VOD", exchangeName: "NASDAQ", currency: "USD", price: 1 });
  expect(alertQuoteError(rule, us)).toBe("Wrong currency: USD");
  for (const currency of ["USD", "GBP", ""]) {
    expect(conflictingAlertReading(rule, "NASDAQ", currency)).toBe(true);
    expect(alertQuoteError(rule, { ...us, currency })).not.toBeNull();
  }
  expect(alertQuoteError(rule, { ...us, exchangeName: "LSE", currency: "GBX" })).toBeNull();
  expect(conflictingAlertReading(rule, "LSE", "GBP")).toBe(false);
  expect(alertQuoteError({ ...rule, listingCurrency: "USD" }, us)).toBeNull();
});

test("pinning a venue without a currency clears the unverified display and unit", () => {
  const alert = { ...createAlert("VOD", "above", 0.8), lastQuoteCurrency: "USD", lastQuotePence: true as const, lastDisplayPrice: 1 };
  acceptAlertListing(alert, createTestQuote({ symbol: "VOD", exchangeName: "LSE", currency: "" }));
  expect(alert.exchange).toBe("LSE");
  expect(alert.listingCurrency).toBeUndefined();
  expect(alert.lastQuoteCurrency).toBeUndefined();
  expect(alert.lastQuotePence).toBeUndefined();
  expect(alert.lastDisplayPrice).toBeUndefined();
});

test("move rules retain legacy currency only when their own listing identifies the market", () => {
  const move = { ...createAlert("VOD", "above", 5), move: true };
  expect(moveRuleOnly({ ...move, lastQuoteCurrency: "USD" }).listingCurrency).toBeUndefined();
  for (const listing of [{ symbol: "VOD:LSE" }, { symbol: "VOD.L" }, { exchange: "LSE" }, { lastQuoteExchange: "LSE" }]) {
    for (const lastQuoteCurrency of ["GBP", "GBp", "GBX"]) {
      const rule = { ...move, ...listing, lastQuoteCurrency };
      expect(moveRuleOnly(rule)).toMatchObject({ exchange: "LSE", listingCurrency: lastQuoteCurrency });
      expect(conflictingAlertReading(rule, "LSE", "GBP")).toBe(false);
      expect(conflictingAlertReading(rule, "LSE", "USD")).toBe(true);
    }
  }
  expect(moveRuleOnly({ ...move, symbol: "VOD.L", lastQuoteExchange: "NASDAQ", lastQuoteCurrency: "USD" }).listingCurrency).toBeUndefined();
  expect(alertVenue({ symbol: "BAC.PR.L" })).toBe("");
});

test("a saved move check supplies its own venue for validation before an unqualified rule restarts", () => {
  const now = Date.now(), session = "2026-11-20";
  const rule = { ...createAlert("0700", "above", 5), move: true };
  const restore = (moveDay: string) => withMoveChecks([{ ...rule, moveDay }], {
    [rule.id]: { exchange: "HKEX", currency: "CNY", armedAt: rule.createdAt, checkedAt: now, percent: 9,
      fired: true, firedAt: now, session },
  })[0]!;
  const checked = restore(session);
  expect(checked).toEqual(moveRuleOnly(rule));
  expect(restore("2026-11-19").moveDay).toBe("2026-11-19");
  const tick = createTestQuote({ symbol: "0700", exchangeName: "HKEX", currency: "HKD", price: 612,
    changePercent: 8, marketState: "REGULAR", changeSessionDate: session });
  expect(judgeMove(checked, tick, now).fired).toBe(true);
  expect(conflictingAlertReading({ symbol: "VOD" }, "NASDAQ", "GBP")).toBe(true);
  expect(conflictingAlertReading({ symbol: "VOD", listingCurrency: "GBP" }, undefined, "USD")).toBe(true);
});

test("a rejected move drops its trading day even when measured from the previous close", () => {
  const now = Date.now(), day = "2026-11-20";
  const rule = { ...createAlert("0700", "above", 5), move: true };
  const tick = createTestQuote({ symbol: "0700", exchangeName: "HKEX", currency: "CNY", price: 612,
    changePercent: 8, marketState: "REGULAR", changeSessionDate: day });
  const judged = judgeMove(rule, tick, now);
  expect(judged.alert).toMatchObject({ moveSession: "2026-11-19", moveDay: day, status: "triggered" });
  const stored = moveChecksOf([{ ...judged.alert, ...moveQuoteFields(tick, now) }]);
  const check = readMoveChecks(stored)[rule.id]!;
  const synced = { ...rule, moveDay: day };
  for (const saved of [check, { ...check, day: undefined }]) {
    const restored = withMoveChecks([synced], { [rule.id]: saved })[0]!;
    expect(restored).toEqual(moveRuleOnly(rule));
    const valid = judgeMove(restored, { ...tick, currency: "HKD" }, now);
    expect(valid.fired).toBe(true);
    expect(valid.alert.moveDay).toBe(day);
  }
  expect(check.day).toBe(day);
  // A later day already synced by another device must not be attributed to this fire.
  const later = { ...rule, moveDay: "2026-11-23" };
  const fired = judgeMove(later, tick, now).alert;
  const checks = moveChecksOf([{ ...fired, ...moveQuoteFields(tick, now) }]);
  expect(checks[rule.id]?.day).toBe(day);
  expect(withMoveChecks([later], checks)[0]?.moveDay).toBe(later.moveDay);
});

test("a rejected local move preserves only distinguishable Cloud days", () => {
  const now = Date.now(), day = "2026-11-20";
  const rule = { ...createAlert("0700", "above", 5), move: true };
  const check = { exchange: "HKEX", currency: "CNY", armedAt: rule.createdAt, checkedAt: now,
    fired: true as const, firedAt: now, session: "2026-11-19" };
  const restore = (moveDay: string, fields: Partial<MoveCheck> = {}) => withMoveChecks([{ ...rule, moveDay }],
    readMoveChecks({ [rule.id]: { ...check, ...fields } }))[0]!.moveDay;
  expect(restore(day, { day: "2026-11-19" })).toBe(day);
  expect(restore(day, { fired: undefined, firedAt: undefined, session: undefined })).toBe(day);
  expect(restore("2026-11-18")).toBe("2026-11-18");
  expect(restore("2026-11-21", { checkedAt: now + 86_400_000 })).toBe("2026-11-21");
  expect(restore("2026-11-21", { firedAt: undefined })).toBe("2026-11-21");
  expect(restore(day)).toBeUndefined();
  // The Hong Kong trading day can already have begun on the previous UTC date.
  expect(restore(day, { firedAt: Date.parse("2026-11-19T23:30:00Z") })).toBeUndefined();
});

test("only compatible local move checks can suppress another fire in the same session", () => {
  const rule = { ...createAlert("0700", "above", 5, "HKEX"), move: true };
  const now = Date.now(), session = "2026-11-20";
  const restore = (exchange: string, currency: string) => withMoveChecks([rule], {
    [rule.id]: { exchange, currency, armedAt: rule.createdAt, checkedAt: now, percent: 9, fired: true, firedAt: now, session },
  })[0]!;
  const tick = createTestQuote({ symbol: "0700", exchangeName: "HKEX", currency: "HKD", price: 612,
    changePercent: 8, marketState: "REGULAR", changeSessionDate: session });
  for (const checked of [restore("HKEX", "CNY"), restore("SZSE", "HKD")]) {
    expect(checked).toEqual(withMoveChecks([rule], {})[0]!);
    expect(judgeMove(checked, tick, now).fired).toBe(true);
  }
  expect(judgeMove(restore("XHKG", "HKD"), tick, now).fired).toBe(false);
});

test.each([
  ["IDX", "XIDX", "JAKARTA"], ["KLSE", "XKLS", "BURSAMY"], ["BKK", "XBKK", "SET"],
  ["BUX", "XBUD", "BUD"], ["ATHEX", "ASEX", "ATH"], ["BCS", "SGO", "BVS"],
  ["XSGO", "SGO", "BVS"], ["IST", "XIST", "BIST"], ["XKAR", "KAR", "PSX"],
] as const)("saved %s and quoted %s identify %s", (alias, quoted, market) => {
  const rule = { symbol: `ABC:${alias}` };
  expect(alertVenue(rule)).toBe(market);
  expect(alertQuoteError(rule, createTestQuote({ symbol: "ABC", exchangeName: quoted, currency: "" }))).toBeNull();
});

test.each([
  ["BTC/GBP", "COINBASE PRO", "GBP", "USD"], ["DOGE/GBP", "KRAKEN", "GBP", "USD"],
  ["BTC-GBP", "CCC", "GBP", "USD"], ["BTC-USD", "CCC", "USD", "GBP"], ["BTC-GBP", "KRAKEN", "GBP", "USD"],
] as const)("the quote leg of %s on %s fixes the alert currency", (symbol, exchange, currency, wrong) => {
  const rule = { symbol, exchange };
  const quote = createTestQuote({ symbol, exchangeName: exchange, currency });
  expect(alertQuoteError(rule, { ...quote, currency: wrong })).toBe(`Wrong currency: ${wrong}`);
  expect(alertQuoteError(rule, quote)).toBeNull();
  expect(conflictingAlertReading(rule, exchange, wrong)).toBe(true);
});

test("a legacy JPX alert requires yen even before its first currency reading", () => {
  const rule = { symbol: "7203", exchange: "JPX" };
  const quote = (currency: string) => createTestQuote({ symbol: "7203", exchangeName: "JPX", currency, price: 3000 });
  expect(alertQuoteError(rule, quote("USD"))).toBe("Wrong currency: USD");
  expect(conflictingAlertReading(rule, "JPX", "USD")).toBe(true);
  expect(alertQuoteError(rule, quote("JPY"))).toBeNull();
  expect(alertQuoteError({ ...rule, listingCurrency: "USD" }, quote("JPY"))).not.toBeNull();
});

test.each([
  ["900901", "SSE", "USD"], ["200002", "SZSE", "HKD"], ["RY.U", "TSX", "USD"],
  ["D05", "SGX", "USD"], ["VWRL", "SWX", "USD"], ["EGS3C251C013-USD", "EGX", "USD"],
  ["ABC.XYZ", "EGX", "EGP"], ["ABC-XAU", "EGX", "EGP"], ["RY.U", "TSX", "CAD"],
] as const)("an unpinned %s alert on %s can accept a %s counter", (symbol, exchange, currency) => {
  const quote = createTestQuote({ symbol, exchangeName: exchange, currency });
  expect(alertQuoteError({ symbol, exchange }, quote)).toBeNull();
});

test("legacy units require a compatible market including index publishers and London aliases", () => {
  const read = (symbol: string, exchange: string, lastQuoteExchange: string, lastQuoteCurrency: string, currency: string) =>
    alertQuoteError({ symbol, exchange, lastQuoteExchange, lastQuoteCurrency }, createTestQuote({ symbol, exchangeName: exchange, currency }));
  expect(read("VOD", "LSE", "XLON", "GBp", "USD")).toBe("Wrong currency: USD");
  expect(read("VOD", "LSE", "NASDAQ", "USD", "GBP")).toBeNull();
  expect(read("VOD", "LSE", "IOB", "GBP", "GBp")).toBeNull();
  expect(read("600000", "SSE", "SHH", "RMB", "CNH")).toBeNull();
  expect(read("600000", "SSE", "SHH", "CNH", "USD")).toBe("Wrong currency: USD");
  expect(read("^VIX", "CXI", "CBOE INDICES", "USD", "GBP")).toBe("Wrong currency: GBP");
});

test("London's international order book uses the London listing", () => {
  expect(alertVenue({ symbol: "SMSN", exchange: "IOB" })).toBe("LSE");
  expect(alertQuoteError({ symbol: "SMSN", exchange: "LSE" },
    createTestQuote({ symbol: "SMSN", exchangeName: "IOB", currency: "USD" }))).toBeNull();
});

test.each([
  ["247540", "KRX", "KOSDAQ", "KRW"],
  ["6488", "TWSE", "TPEX", "TWD"],
  ["SHS", "HNX", "HOSE", "VND"],
  ["BTC/GBP", "COINBASE PRO", "CCC", "GBP"],
])("a separate pricing board for %s requires the confirmed listing", (symbol, exchange, board, currency) => {
  const rule = { symbol, exchange };
  const quote = createTestQuote({ symbol, listingExchangeName: exchange, exchangeName: exchange, tradingExchangeName: board, currency });
  expect(alertQuoteError(rule, quote)).toBeNull();
  expect(alertQuoteError(rule, { ...quote, listingExchangeName: undefined })).not.toBeNull();
  expect(alertQuoteError(rule, { ...quote, listingExchangeName: board })).not.toBeNull();
  expect(alertQuoteError(rule, { ...quote, tradingExchangeName: "SZSE" })).not.toBeNull();
  expect(alertQuoteError(rule, { ...quote, exchangeName: "SZSE" })).not.toBeNull();
});

test("the quote identifies Tokyo even with a suffix, and a route alone never verifies a venue", () => {
  const tokyo = createTestQuote({ symbol: "7203.T", exchangeName: "TSE", currency: "JPY" });
  expect(alertQuoteError({ symbol: "7203:JPX" }, tokyo)).toBeNull();
  const rule = { symbol: "000001:SSE" };
  const routed = createTestQuote({ symbol: "000001", exchangeName: "SZSE", routingExchangeName: "SZSE", currency: "CNY" });
  expect(alertQuoteError(rule, routed)).not.toBeNull();
  expect(alertQuoteError({ symbol: "000001" }, routed)).toBe("Unverified listing");
  expect(alertQuoteError(rule, { ...routed, listingExchangeName: "SSE" })).toBeNull();
});

test("healthy quotes for the same listing, including other US primary markets and currency spellings", () => {
  for (const [symbol, exchange, exchangeName, currency] of [
    ["000001", "SSE", "SHH", "CNY"],
    ["000001", "SHH", "XSHG", "CNY"],
    ["7203", "JPX", "TSE", "JPY"],
    ["7203", "TSE", "JPX", "JPY"],
    ["SPY", "ARCA", "NYSEARCA", "USD"],
    ["AAPL", "NASDAQ", "NYSE", "USD"],
    ["AAPL", "NYSE", "NASDAQ", "USD"],
    ["VOD", "LSE", "XLON", "GBP"],
    ["VOD", "LSE", "LSE", "GBp"],
    ["VOD", "LSE", "LSE", "GBX"],
    ["0700", "HKEX", "XHKG", "HKD"],
    ["80700", "HKEX", "SEHK", "CNY"],
    ["80700", "HKEX", "HKEX", "CNH"],
    ["80700", "HKEX", "HKEX", "RMB"],
    ["83188", "HKEX", "HKEX", "CNY"],
    ["87001", "HKEX", "HKEX", "CNY"],
    ["9001", "HKEX", "HKEX", "USD"],
    ["3188", "HKEX", "HKEX", "HKD"],
    ["EURUSD=X", "CCY", "FX", "USD"],
    ["USDCNH=X", "CCY", "FX", "CNH"],
    ["^VIX", "CXI", "CBOE INDICES", "USD"],
    ["GC=F", "CMX", "COMEX", "USD"],
    ["BTC-USD", "CCC", "CCC", "USD"],
    ["TCEHY", "OTC", "PNK", "USD"],
    ["0700", "HKEX", "HKEX", ""],
  ] as const) {
    const rule = { symbol, exchange, listingCurrency: symbol === "VOD" ? "GBP" : currency };
    expect(alertQuoteError(rule, createTestQuote({ symbol, exchangeName, currency })), [symbol, exchange, exchangeName, currency].join(" ")).toBeNull();
  }
  const contract = `ESZ${new Date().getUTCFullYear() % 100}`;
  expect(alertQuoteError({ symbol: contract, exchange: "CME" },
    createTestQuote({ symbol: contract + ".CME", exchangeName: "CME", currency: "USD" }))).toBeNull();
  const rule = { symbol: "0700", exchange: "HKEX" };
  expect(alertQuoteError(rule, createTestQuote({ symbol: "0700", currency: "HKD" }))).toBe("Unverified listing");
  expect(alertQuoteError(rule, createTestQuote({ symbol: "80700", exchangeName: "HKEX", currency: "HKD" }))).toContain("symbol");
  expect(alertQuoteError(rule, createTestQuote({ symbol: "00700.HK", currency: "HKD" }))).toBeNull();
  expect(alertQuoteError({ symbol: "VOD", exchange: "LSE", listingCurrency: "GBP" },
    createTestQuote({ symbol: "VOD", exchangeName: "LSE", currency: "USD" }))).toContain("currency");
});

test("a missing quote currency needs independent evidence for a pinned unit, unlike a saved reading", () => {
  const check = (symbol: string, exchange: string, listingCurrency: string) =>
    alertQuoteError({ symbol, exchange, listingCurrency }, createTestQuote({ symbol, exchangeName: exchange, currency: " " }));
  expect(check("9001", "HKEX", "USD")).toBe("Unverified currency");
  expect(check("VOD", "LSE", "GBP")).toBe("Unverified currency");
  expect(check("80700", "HKEX", "CNY")).toBeNull();
  expect(check("AAPL", "NASDAQ", "USD")).toBeNull();
  expect(check("EURUSD=X", "CCY", "USD")).toBeNull();
  const legacy = { symbol: "9001", exchange: "HKEX", lastQuoteCurrency: "USD" };
  expect(alertQuoteError(legacy, createTestQuote({ symbol: "9001", exchangeName: "XHKG", currency: "" }))).toBe("Unverified currency");
  expect(conflictingAlertReading(legacy, "HKEX", undefined)).toBe(false);
});

test("HKEX counter code boundaries exclude only the conflicting units", () => {
  for (const rmb of ["CNH", "CNY", "rmb"]) {
    for (const code of ["00001", "9999", "40000", "69999"]) {
      expect(hkexCurrencyConflict(code, rmb)).toBe(true);
      expect(hkexCurrencyConflict(code, "EUR")).toBe(false);
    }
    for (const code of ["80000", "89999"]) {
      expect(hkexCurrencyConflict(code, rmb)).toBe(false);
      expect(hkexCurrencyConflict(code, "HKD")).toBe(true);
    }
    for (const code of ["0", "10000", "30000", "39999", "70000", "79999", "90000", "99999"]) {
      expect(hkexCurrencyConflict(code, rmb)).toBe(false);
      expect(hkexCurrencyConflict(code, "HKD")).toBe(false);
    }
  }
});

test("level duplicates are unit-aware in either order, including older readings and currency aliases", () => {
  const bare = createAlert("VOD", "above", 0.8);
  const sterling = { ...bare, listingCurrency: "GBP" };
  const usd = { ...bare, exchange: "NASDAQ", listingCurrency: "USD" };
  const legacy = { ...bare, lastQuoteExchange: "LSE", lastQuoteCurrency: "GBX" };
  const same = (a: typeof bare, b: typeof bare) => [sameLevelRule(a, b), sameLevelRule(b, a)];
  expect(same(sterling, usd)).toEqual([false, false]);
  expect(same(sterling, { ...bare, symbol: "VOD:NASDAQ" })).toEqual([false, false]);
  expect(same(sterling, { ...bare, listingCurrency: "USD" })).toEqual([false, false]);
  expect(same(legacy, { ...bare, listingCurrency: "USD" })).toEqual([false, false]);
  expect(same(sterling, legacy)).toEqual([true, true]);
  expect(same(usd, { ...usd, exchange: "NYSE" })).toEqual([true, true]);
  expect(same(sterling, bare)).toEqual([true, true]);
});

test("bulk move adds distinguish currencies on the same venue and still collapse repeated listings", () => {
  const listing = { symbol: "9001", exchange: "HKEX" };
  const saved = { ...createAlert("9001", "above", 5, "HKEX"), move: true as const, listingCurrency: "HKD" };
  const plan = planMoveAlerts({ kind: "move", symbols: ["9001"], condition: "above", percent: 5 },
    ["USD", "HKD", "USD"].map(currency => ({
      input: "9001", listing, quote: createTestQuote({ symbol: "9001", exchangeName: "HKEX", currency }),
    })), [saved]);
  expect(plan.added.map(rule => rule.listingCurrency)).toEqual(["USD"]);
  expect(plan.existing.map(entry => entry.alert.id)).toEqual([saved.id]);
  expect(plan.sameListing.map(entry => entry.alert.id)).toEqual([plan.added[0]!.id]);
});

test.each([
  ["AAPL:NASDAQ", undefined, "GBP"], ["AAPL", "NASDAQ", "GBP"], ["USDJPY=X", "CCY", "USD"],
  ["0700", "HKEX", "CNH"], ["80700", "HKEX", "HKD"],
] as const)("charts reject an incompatible unit for %s even without a cached quote", (symbol, exchange, unit) => {
  const target = { symbol, exchange };
  expect(addChartLevelAlert("[]", { target, unit, lastPrice: 90 }, 100, [])).toHaveProperty("error");
  expect(addLevelAlert("[]", { ...target, listingCurrency: unit }, 100, 90)).toHaveProperty("error");
});

test("a USD chart level can coexist with a bare GBP alert at the same price", () => {
  const sterling = { ...createAlert("VOD", "above", 0.8), listingCurrency: "GBP" };
  const json = serializeAlerts([sterling]);
  const target = { symbol: "VOD", exchange: "NASDAQ", listingCurrency: "USD" };
  const result = addChartLevelAlert(json, { target, unit: "USD", lastPrice: 0.7 }, 0.8, []);
  if ("error" in result) throw new Error(result.error);
  expect(result.created).toBe(true);
  expect(result.alert).toMatchObject({ exchange: "NASDAQ", listingCurrency: "USD" });
  expect(activePriceAlertsFor(result.json, target)).toEqual([result.alert]);
  const bare = { symbol: "VOD", listingCurrency: "GBP" };
  expect(activePriceAlertsFor(result.json, bare)).toEqual([sterling]);
  expect(addLevelAlert(serializeAlerts([result.alert]), bare, 0.8, 0.7)).toMatchObject({ created: true });
  expect(addLevelAlert(json, { symbol: "VOD" }, 0.8, 1, { currency: "USD", pence: false })).toMatchObject({ created: true });
  expect(addChartLevelAlert(result.json, { target, unit: "USD", lastPrice: 0.7 }, 0.8, [])).toMatchObject({ created: false });
});

test("active levels match a chart's currency even before its venue resolves", () => {
  const json = serializeAlerts([{ ...createAlert("VOD", "above", 0.8), listingCurrency: "GBP" }]);
  const levels = (listingCurrency: string) => activePriceAlertsFor(json, { symbol: "VOD", listingCurrency });
  expect(levels("USD")).toHaveLength(0);
  expect(levels("GBX")).toHaveLength(1);
});

test("a primed chart checks the print's venue after contribution normalization", () => {
  const instrument = { symbol: "000001", exchange: "SSE" };
  const print = createTestQuote({ symbol: instrument.symbol, exchangeName: "SZSE", listingExchangeName: "SSE",
    providerId: "test-provider", currency: "CNY", price: 3550 });
  const financials = resolveTickerFinancialsQuoteState(null, print)!;
  const coordinator = new MarketDataCoordinator(createTestDataProvider());
  try {
    coordinator.primeCachedFinancials([{ instrument, financials }]);
    const cached = coordinator.getQuoteEntry(instrument).data!;
    expect(cached.exchangeName).toBe("SSE");
    const chart = { target: instrument, unit: "CNY", lastPrice: 3200 };
    expect(addChartLevelAlert("[]", chart, 3400, [cached])).toMatchObject({
      alert: { condition: "above", exchange: "SSE", listingCurrency: "CNY" },
    });
    expect(originalTickListing(cached)).toMatchObject({ exchangeName: "SZSE", listingExchangeName: "SSE" });
  } finally {
    coordinator.destroy();
  }
});

test("a chart alert checks the original listing of a cached price before choosing direction", () => {
  const target = { symbol: "000001", exchange: "SSE" };
  const chart = { target, unit: "CNY", lastPrice: 3200 };
  const displayed = createTestQuote({ symbol: target.symbol, exchangeName: "SSE", price: 3550, currency: "CNY" });
  rememberTickListing(displayed, { ...displayed, exchangeName: "SZSE" });
  expect(addChartLevelAlert("[]", chart, 3400, [displayed])).toMatchObject({
    alert: { exchange: "SSE", listingCurrency: "CNY", condition: "above" },
  });
  const unqualified = { ...chart, target: { symbol: target.symbol } };
  expect(addChartLevelAlert("[]", unqualified, 3400, [displayed])).toMatchObject({
    alert: { exchange: "SZSE", condition: "below" },
  });
  const shanghai = createTestQuote({ symbol: target.symbol, exchangeName: "SSE", price: 3500, currency: "CNY" });
  expect(addChartLevelAlert("[]", chart, 3400, [displayed, shanghai])).toMatchObject({
    alert: { exchange: "SSE", condition: "below" },
  });
});

test("a chart level ignores a cached quote in another currency when choosing the listing and direction", () => {
  const chart = { target: { symbol: "VOD" }, unit: "GBP", lastPrice: 0.7 };
  const wrong = createTestQuote({ symbol: "VOD", exchangeName: "NASDAQ", currency: "USD", price: 1 });
  const result = addChartLevelAlert("[]", chart, 0.8, [wrong]);
  if ("error" in result) throw new Error(result.error);
  const saved = deserializeAlerts(result.json)[0]!;
  expect(saved).toMatchObject({ condition: "above", targetPrice: 0.8, listingCurrency: "GBP", lastQuoteCurrency: "GBP" });
  expect(saved.exchange).toBeUndefined();
  const london = { ...wrong, exchangeName: "LSE", currency: "GBX" };
  expect(addChartLevelAlert("[]", chart, 0.8, [{ ...london, currency: "USD" }])).toMatchObject({
    alert: { condition: "above", exchange: undefined, listingCurrency: "GBP" },
  });
  expect(addChartLevelAlert("[]", chart, 0.8, [wrong, london])).toMatchObject({
    alert: { condition: "below", exchange: "LSE", listingCurrency: "GBX" },
  });
});

test("edits, rearming and chart duplicates use the last venue of an old rule", () => {
  const rule = { ...createAlert("000001", "above", 3400), lastQuoteExchange: "SHH" };
  expect(sameLevelRule(rule, createAlert("000001:SSE", "above", 3400, "SSE"))).toBe(true);
  expect(sameLevelRule(rule, createAlert("000001", "above", 3400, "SZSE"))).toBe(false);
  expect(alertVenue(rearmAlert(rule))).toBe("SSE");
  expect(editAlert(rule, "000001:SZSE", "above", 20).exchange).toBe("SZSE");
  const level = (exchange: string) => addLevelAlert(serializeAlerts([rule]), { symbol: "000001", exchange }, 3400, 3200);
  expect(level("XSHG")).toMatchObject({ created: false });
  expect(level("SZSE")).toMatchObject({ created: true });
});
