import type { PaneLock } from "../../../types/plugin";
import { optionsUnavailableTitle, unservedOptionsVenue } from "../../../market-data/options-alternatives";
import { resolveHeadlessInstrument } from "../shared/headless-market-data";
import { FLOW_FREE_ROUTE } from "../shared/options-pro-copy";
import { proLockNote, type FreeRoute, type ProLock } from "../shared/pro-lock-note";

/**
 * The listing's option chain, which needs no account, where options are
 * served for it: LHA:XETRA has none, and `options LHA:XETRA` says so.
 */
const OPTIONS_ROUTE: FreeRoute = {
  text: (ticker, company) => `gloom options ${ticker} lists ${company}'s option chain, each contract with its volume and open interest.`,
  wall: () => FLOW_FREE_ROUTE,
  answers: async (symbol, context) => {
    const { symbol: ticker, exchange } = await resolveHeadlessInstrument(context, symbol);
    if (unservedOptionsVenue(ticker, exchange)) return false;
    if (!context.marketData.getOptionsChain) return null;
    const chain = await context.marketData.getOptionsChain(ticker, exchange ?? "");
    return chain.expirationDates.length + chain.calls.length + chain.puts.length > 0 ? true : null;
  },
};

/**
 * FLOW is Pro whole: the one scanner with no delayed tier to fall back to.
 * The options chain needs no account and lists each contract's day volume and
 * open interest, the raw counts behind a sweep or a block, without the prints.
 * FLOW takes a ticker only to narrow the market to one name, so the note
 * repeats it only when the reader gave one, and only when the listing has
 * options served: FLOW's prints are of the same US options.
 */
export const FLOW_LOCK: ProLock = {
  token: "FLOW",
  argument: "optional",
  does: "it streams real-time sweeps, blocks and large premium prints across US options exchanges",
  shows: "it",
  free: [OPTIONS_ROUTE],
  // "Options on HKEX listings (0700:HKEX) are not served": no plan serves them, FLOW's included.
  noneFor: (ticker) => `${optionsUnavailableTitle(ticker).replace(/\.$/, "")}, so FLOW has no prints of it.`,
};

export function flowLockNote(lock: PaneLock): Promise<string> {
  return proLockNote(lock, FLOW_LOCK);
}
