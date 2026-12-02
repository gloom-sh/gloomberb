import { DAY_SO_FAR_TEXT } from "../../../time-series/session-bar";
import { dailyBarState, NOT_FINAL_TEXT, NOT_SETTLED_TEXT, type DailyBarFields, type DailyBarListing } from "../../../time-series/daily-bar-state";
import type { PricePoint } from "../../../types/financials";

interface DatedBar {
  partial?: boolean;
  unsettled?: boolean;
}

/** A bar the source flags unfinished: partial or unsettled. */
export function isFormingBar(bar: DatedBar): boolean {
  return bar.partial === true || bar.unsettled === true;
}

/** What a bar left out is (dailyBarState): `verified-close` only where the study reads whole bars. */
export type FormingBarKind = "day-so-far" | "not-final" | "unsettled" | "verified-close";

export interface FormingBarsOptions {
  /** The listing the bars are of; without one, a bar its venue cannot place is not final. */
  listing?: DailyBarListing | null;
  now?: number;
  /** The study reads closes alone, so a US cash close the quote verifies at the bell is kept. */
  closesOnly?: boolean;
}

export interface FormingBarsStep<T> {
  /** The bars the study reads, oldest first as given. */
  bars: T[];
  /** The bars left out, each with what it is. */
  left: { bar: T; kind: FormingBarKind }[];
  /** Bars kept as verified US cash closes alone (`closesOnly`): said as GR and CORR say them (VERIFIED_CLOSE_TEXT). */
  verifiedCloses: T[];
}

/**
 * The step a daily study takes before it reads closes (BT's run, HVG's
 * estimates, HIVG's realized volatility): a bar that is not final is left
 * out, and the report says what it is, by the venue's own clock as GR and
 * CORR read it (dailyBarState): a session still trading is today so far (its
 * close is the latest price); one that has ended with its bar still flagged
 * partial is not final; a future's closed session whose settlement is not in
 * yet is not yet settled. Each close can still move, so a study that kept it
 * would give another answer read again. A US cash close the quote verifies at
 * the bell is a finished close: a study that reads closes alone keeps it and
 * reads nothing else of it (its open, high, low and volume are unverified);
 * one that reads whole bars leaves it out as a close only.
 */
export function formingBarsStep<T extends DailyBarFields>(bars: readonly T[], options?: FormingBarsOptions & { closesOnly?: false }): FormingBarsStep<T>;
export function formingBarsStep(bars: readonly PricePoint[], options: FormingBarsOptions): FormingBarsStep<PricePoint>;
export function formingBarsStep(bars: readonly DailyBarFields[], options: FormingBarsOptions = {}): FormingBarsStep<DailyBarFields> {
  const listing = options.listing ?? {};
  const now = options.now ?? Date.now();
  const kept: DailyBarFields[] = [];
  const left: FormingBarsStep<DailyBarFields>["left"] = [];
  const verifiedCloses: DailyBarFields[] = [];
  for (const bar of bars) {
    if (!isFormingBar(bar)) {
      kept.push(bar);
      continue;
    }
    const state = dailyBarState(listing, bar, now);
    if (state.kind === "final") kept.push(bar);
    else if (state.kind !== "verified-close") left.push({ bar, kind: state.kind });
    else if (!options.closesOnly) left.push({ bar, kind: "verified-close" });
    else {
      const closeOnly = { date: bar.date, close: bar.close };
      kept.push(closeOnly);
      verifiedCloses.push(closeOnly);
    }
  }
  return { bars: kept, left, verifiedCloses };
}

const KIND_TEXT: Record<FormingBarKind, string> = {
  "day-so-far": DAY_SO_FAR_TEXT,
  "not-final": NOT_FINAL_TEXT,
  unsettled: NOT_SETTLED_TEXT,
  // Among other kinds, a close-only bar's daily bar is not final.
  "verified-close": NOT_FINAL_TEXT,
};

/**
 * What the bars left out are, after their dates: "is today so far (partial)",
 * "is not final (partial)", "is not yet settled (unsettled)", "is a verified
 * regular-session close only, not a full daily bar (partial)", or for several
 * of more than one kind "are not final or today so far".
 */
export function formingBarsState(left: readonly { bar: DatedBar; kind: FormingBarKind }[]): string {
  const one = left.length === 1;
  const bars = left.map(({ bar }) => bar);
  const flag = bars.every((bar) => bar.partial === true) ? " (partial)"
    : bars.every((bar) => bar.unsettled === true) ? " (unsettled)" : "";
  const kinds = [...new Set(left.map(({ kind }) => kind))];
  if (kinds.length === 1 && kinds[0] === "verified-close") {
    return one ? `is a verified regular-session close only, not a full daily bar${flag}`
      : `are verified regular-session closes only, not full daily bars${flag}`;
  }
  const texts = [...new Set(kinds.map((kind) => KIND_TEXT[kind]))];
  return `${one ? "is" : "are"} ${texts.join(" or ")}${flag}`;
}
