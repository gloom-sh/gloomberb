import { isUsListingExchange, parsePublicTickerKey } from "../../utils/exchanges";
import { isRecord } from "../../utils/guards";

/**
 * "Start here": the band a first visit to the browser app gets above its panes, three things to do on the company it
 * is on. It goes once they are done, once it is closed, or after a week.
 */

export type StartHereStep = "company" | "compare" | "ask";
export const START_HERE_STEPS: readonly StartHereStep[] = ["company", "compare", "ask"];

/** The test it is shown in: `band` shows it, `control` is a first visit without it. */
export const START_HERE_EXPERIMENT = "start_here";
export const START_HERE_ARMS = ["control", "band"] as const;
export type StartHereArm = (typeof START_HERE_ARMS)[number];

const KEPT_MS = 7 * 86_400_000;

/** What this browser keeps of it. */
export interface StartHereRecord {
  arm: StartHereArm;
  startedAt: number;
  done: StartHereStep[];
  closed?: boolean;
}

export function readStartHereRecord(value: unknown): StartHereRecord | null {
  if (!isRecord(value) || typeof value.startedAt !== "number") return null;
  const arm = START_HERE_ARMS.find((candidate) => candidate === value.arm);
  if (!arm) return null;
  const saved: unknown[] = Array.isArray(value.done) ? value.done : [];
  return {
    arm,
    startedAt: value.startedAt,
    done: START_HERE_STEPS.filter((step) => saved.includes(step)),
    ...(value.closed === true ? { closed: true } : {}),
  };
}

/** Whether a kept record still shows the band. */
export function startHereShows(record: StartHereRecord, now: number): boolean {
  return record.arm === "band" && !record.closed && now - record.startedAt < KEPT_MS;
}

export function withStepDone(record: StartHereRecord, step: StartHereStep): StartHereRecord {
  return record.done.includes(step) ? record : { ...record, done: START_HERE_STEPS.filter((entry) => entry === step || record.done.includes(entry)) };
}

/** The listing as someone types it: a US one by its ticker alone. */
export function typedTicker(key: string): string {
  const { symbol, exchange } = parsePublicTickerKey(key);
  return exchange && isUsListingExchange(exchange) ? symbol : key;
}

/** What the company is compared with: the S&P 500's fund, or the Nasdaq 100's for the S&P 500 itself. */
export function comparisonFor(symbol: string): { symbol: string; name: string } {
  return /^(?:SPY|SPX|\^GSPC|VOO|IVV)(?::|$)/.test(symbol)
    ? { symbol: "QQQ", name: "Nasdaq 100" }
    : { symbol: "SPY", name: "S&P 500" };
}
