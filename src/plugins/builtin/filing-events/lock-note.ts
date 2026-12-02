import type { PaneLock } from "../../../types/plugin";
import { filesForm } from "../shared/free-routes";
import { proLockNote, type ProLock } from "../shared/pro-lock-note";

/**
 * EK is Pro whole (`useProFeatureWall`): signed out it shows the sign-in wall
 * and on a free account the Pro wall, never a partial feed. The 8-Ks themselves
 * are in SEC, which needs no account: its rows carry each 8-K's filing date,
 * acceptance time and items, by number and in words. A company filing no 8-Ks
 * (ASML files 6-Ks) gets no route.
 */
export const EK_LOCK: ProLock = {
  token: "EK",
  does: "it reads each 8-K and sums up what it said and who it names",
  shows: "them",
  free: [{
    text: (ticker, company) => `gloom fn SEC ${ticker} lists ${company}'s recent filings, 8-Ks among them, each with its filing date and its items by number and name.`,
    wall: () => "SEC lists the 8-Ks, each with its items",
    answers: (symbol, context) => filesForm(symbol, "8-K", context),
  }],
};

export function filingEventsLockNote(lock: PaneLock): Promise<string> {
  return proLockNote(lock, EK_LOCK);
}
