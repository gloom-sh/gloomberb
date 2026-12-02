import { describe, expect, test } from "bun:test";
import { foldStreamTick, mergeStreamTickRanges, type StreamTickRange } from "../../../market-data/quotes/tick-range";
import type { Quote } from "../../../types/financials";
import { evaluateAlert, createAlert, editAlert, rearmAlert, serializeAlerts, deserializeAlerts, readAlertsStoreError, tickTrigger } from "./alert-engine";
import { useAlertTestClock } from "./test-fixture";
import { parseAlertCommandValues } from "./command";
import { appendFiredAlert, readFiredAlerts, type FiredAlertInput } from "./fired-log";
import { firedAlertAction, firedRuleFromLog, openFiredRule } from "./fired-open";
import { clearAlertFocus, getAlertFocus } from "./focus";
import { clearCalendarReleaseRequest, getCalendarReleaseRequest } from "../econ/focus";
import { eventRuleNextLevel, levelRuleNextLevel } from "./next-level";
import { createResearchAlert } from "./research-builder";
import { readResearchRule } from "./research-rules";

useAlertTestClock();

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

test("the ticks a frame folds in set off a price alert exactly when one of them, judged in turn, would", () => {
  // A fixed sequence of draws, so every run checks the same cases.
  let seed = 7;
  const draw = (count: number) => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((seed / 2_147_483_648) * count);
  };
  // Prices on and either side of the level, where touching it counts as either side.
  const prices = [98, 99, 100, 101, 102];
  const range = (part: number[]) => part.reduce<StreamTickRange | null>((ticks, price) => foldStreamTick(ticks, { price } as Quote), null);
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
