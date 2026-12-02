import type { PricePoint } from "../types/financials";
import { tickDecimals } from "../market-data/futures-board";
import { maxDrawdown } from "../utils/max-drawdown";
import { historyRolls, type HistoryRoll, type HistoryRow } from "./history-rows";

/**
 * How `history <root>=F --back-adjust` closes the gap at each roll: by the
 * points between the two contracts (difference, the default), which keeps
 * moves in points, or by their ratio, which keeps them in percent.
 */
export type BackAdjustMethod = "difference" | "ratio";

/** A roll as the back-adjusted series stitched it: the two contracts' closes on the day it used, and the gap closed. */
export interface StitchedRoll extends HistoryRoll {
  /** The day both contracts' closes are read on: the roll's own bar, or the one before it when the outgoing contract has none. */
  on: string;
  fromClose: number;
  toClose: number;
  /** What every price before the roll moved by: points added (difference), or the factor it was multiplied by (ratio). */
  adjustment: number;
}

/** A contract's daily closes by date, `YYYY-MM-DD`. */
export type ContractCloses = ReadonlyMap<string, number>;

/** The daily closes of a contract's bars, by date. */
export function contractCloses(points: readonly PricePoint[]): ContractCloses {
  const closes = new Map<string, number>();
  for (const point of points) {
    const time = point.date instanceof Date ? point.date.getTime() : new Date(point.date as string | number).getTime();
    if (Number.isFinite(time) && Number.isFinite(point.close)) closes.set(new Date(time).toISOString().slice(0, 10), point.close);
  }
  return closes;
}

const round = (value: number) => Math.round(value * 1e8) / 1e8;

/**
 * A continuous future's bars stitched into one series at the rolls they
 * name (historyRolls): at each roll the gap between the incoming and the
 * outgoing contract on the same day is closed, every price before it moved
 * by that gap (or scaled by it), the newest contract's prices left as they
 * traded. The gap is read on the roll's own bar from the outgoing contract's
 * close that day (`closes(from)`); where it has none, on the bar before from
 * the incoming contract's close. Volumes are left alone. A roll neither
 * contract's bars can price ends the comparable span. Bars before that
 * span, including bars with no contract attribution, stay as traded.
 */
export function backAdjustHistory<Row extends Pick<HistoryRow, "date" | "open" | "high" | "low" | "close" | "contract" | "roll">>(
  rows: readonly Row[],
  method: BackAdjustMethod,
  closes: (contract: string) => ContractCloses | undefined,
  tick?: number,
): { rows: Row[]; rolls: StitchedRoll[]; unstitched: HistoryRoll[]; from: string | null } {
  const day = (row: Row) => row.date.slice(0, 10);
  const quantize = tick && Number.isFinite(tick) && tick > 0
    ? (value: number) => Number((Math.round(value / tick) * tick).toFixed(tickDecimals(tick)))
    : round;
  const stitched: StitchedRoll[] = [];
  const unstitched: HistoryRoll[] = [];
  let start = rows.findLastIndex((row) => !row.contract) + 1;
  for (const roll of historyRolls(rows)) {
    const at = rows.findIndex((row) => row.date === roll.date);
    const own = rows[at]!;
    const before = rows[at - 1];
    const outgoing = closes(roll.from)?.get(day(own));
    const incoming = before ? closes(roll.to)?.get(day(before)) : undefined;
    const stitch = (on: string, from: number | null | undefined, to: number | null | undefined): StitchedRoll | null => {
      if (from == null || to == null) return null;
      const fromClose = quantize(from);
      const toClose = quantize(to);
      if (method === "ratio" && (fromClose <= 0 || toClose <= 0)) return null;
      return { ...roll, on, fromClose, toClose, adjustment: method === "ratio" ? toClose / fromClose : quantize(toClose - fromClose) };
    };
    const priced = stitch(day(own), outgoing, own.close) ?? (before ? stitch(day(before), before.close, incoming) : null);
    if (priced) stitched.push(priced);
    else {
      unstitched.push(roll);
      start = Math.max(start, at);
    }
  }
  const from = rows[start]?.date ?? null;
  const rolls = from ? stitched.filter((roll) => roll.date > from) : [];
  // Newest first: each roll moves every price before it, on top of the rolls after it.
  let shift = method === "ratio" ? 1 : 0;
  let next = rolls.length - 1;
  const adjusted = [...rows];
  for (let index = rows.length - 1; index >= start; index--) {
    const row = rows[index]!;
    while (next >= 0 && row.date < rolls[next]!.date) {
      shift = method === "ratio" ? shift * rolls[next]!.adjustment : shift + rolls[next]!.adjustment;
      next--;
    }
    if (next === rolls.length - 1) continue;
    const move = (price: number | null) => price == null ? null : quantize(method === "ratio" ? price * shift : price + shift);
    adjusted[index] = { ...row, open: move(row.open), high: move(row.high), low: move(row.low), close: move(row.close) };
  }
  return { rows: adjusted, rolls, unstitched, from };
}

export function backAdjustedDrawdown(rows: readonly Pick<HistoryRow, "date" | "close">[], from: string | null) {
  return from == null ? null : maxDrawdown(rows.filter((row) => row.date >= from));
}

/**
 * "CLX26 to CLZ26 on 2026-10-16 (+0.62)": each roll stitched, newest last,
 * as the warning lists them, and from when the bars name their contracts
 * when the first ones do not (`namedFrom`): a roll before that is not known,
 * so it is left as traded. A roll no close could price (`unstitched`) is
 * named with the contracts the source served no bars of (`unserved`).
 */
export function stitchedRollsNote(
  symbol: string,
  method: BackAdjustMethod,
  rolls: readonly StitchedRoll[],
  from: string | null = null,
  unstitched: readonly HistoryRoll[] = [],
  unserved: ReadonlySet<string> = new Set(),
): string {
  const span = from ? ` The comparable span starts ${from.slice(0, 10)}; earlier bars are as traded and excluded from drawdown.`
    : " No continuous span of attributed bars reaches the last bar; drawdown is unavailable.";
  const left = unstitched.map((roll) => {
    const missing = [roll.from, roll.to].filter((contract) => unserved.has(contract));
    const why = missing.length > 0 ? `the source served no bars of ${missing.join(" or ")}` : "no usable overlap in the two contracts’ closes on that day or the bar before";
    return ` ${roll.from} to ${roll.to} on ${roll.date.slice(0, 10)} is left as traded: ${why}.`;
  }).join("");
  if (rolls.length === 0) {
    return `${symbol} has no stitched rolls in the comparable span.${left}${span}`;
  }
  const listed = rolls.map((roll) => {
    const amount = method === "ratio" ? `x${roll.adjustment.toFixed(6)}` : `${roll.adjustment >= 0 ? "+" : ""}${roll.adjustment}`;
    return `${roll.from} to ${roll.to} on ${roll.date.slice(0, 10)} (${amount}${roll.on !== roll.date.slice(0, 10) ? `, read on ${roll.on}` : ""})`;
  });
  return `${symbol} back-adjusted by ${method === "ratio" ? "ratio" : "difference"} at ${rolls.length === 1 ? "its roll" : `${rolls.length} rolls`}: `
    + `${listed.join("; ")}. Within that span, prices before a stitched roll are ${method === "ratio" ? "scaled by the close ratio" : "moved by the close difference"}; `
    + `the newest contract's prices are as traded.${left}${span}`;
}
