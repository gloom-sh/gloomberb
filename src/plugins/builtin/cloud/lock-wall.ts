import { useEffect, useState } from "react";
import { apiClient } from "../../../api-client";
import { usePaneVisible } from "../../../state/app/activity";
import { displayTickerKey, parsePublicTickerKey } from "../../../utils/exchanges";
import { logFailure } from "../../../utils/log-failure";
import { useAssetData } from "../../runtime";
import type { PaneLock } from "../../../types/plugin";
import { knownLockOffer, lockOffer, lockWallCopy, type LockOffer, type LockWallCopy, type ProLock } from "../shared/pro-lock-note";

/** A wall with nothing to add: it has no lock, or its routes could not be asked. */
const NOTHING: LockOffer = { free: null, uncovered: false };

/**
 * Never fires. A route's answer is kept for the next wall of the symbol, so
 * no wall closing stops its check; the check's own deadline does.
 */
const NEVER = new AbortController().signal;

/**
 * How often in a row one wall asks its routes without a whole answer. An
 * answer cut short (a read that failed or outran the deadline) is asked for
 * again behind the wall it left, so a slow first read of a listing abroad
 * still ends in what the lock offers; a service that stays down is let be.
 */
const MAX_ASKS = 3;

/** What a wall last showed for one lock and listing, and how its asking stands. */
interface Shown {
  lock: ProLock;
  key: string;
  offer: LockOffer;
  /** Every check behind `offer` answered: an ask cut short later never replaces it. */
  whole: boolean;
  /** The asks in a row that were cut short. */
  misses: number;
}

const sameOffer = (a: LockOffer, b: LockOffer) => a.free === b.free && a.uncovered === b.uncovered;

export interface LockWall extends LockWallCopy {
  /**
   * The lock's routes are being asked for the first time for this listing. The
   * wall waits for them, a few seconds at most, so it seldom shows an ask it
   * then takes back and its buttons seldom move under the pointer. A wall that
   * has shown something for the listing never waits again.
   */
  pending: boolean;
}

/**
 * What a pane's wall says for its lock and the pane's ticker, decided as the
 * pane's `fn` note decides it (`lockOffer`): the free route to name, or that
 * no plan reads anything for the ticker. `gate` is the wall asking: the
 * sign-in wall or the upgrade wall. The routes are asked once the pane is on
 * screen, and an answer is kept a while, so a wall drawn again says the same
 * at once.
 *
 * A wall only waits before it has shown anything for the listing. Once it
 * has, whatever is asked next (a kept answer that ran out, market data that
 * came after the first draw, an ask that was cut short) is asked behind what
 * the wall shows, which stays until a whole answer replaces it.
 */
export function useLockWall(lock: ProLock | undefined, gate: PaneLock["gate"], symbol: string | null | undefined, exchange = ""): LockWall {
  const marketData = useAssetData();
  const visible = usePaneVisible();
  const argument = symbol?.trim() || null;
  const key = `${argument ?? ""}\n${exchange}`;
  const [shown, setShown] = useState<Shown | null>(null);
  const mine = shown && shown.lock === lock && shown.key === key ? shown : null;
  // Every check it rests on answered and is still kept: nothing to ask.
  const known = lock ? knownLockOffer(lock, argument) : null;
  // Without market data nothing can be asked, and the wall stands as it is until some arrives.
  const offer = known ?? mine?.offer ?? (lock && marketData ? null : NOTHING);
  const misses = mine?.misses ?? 0;
  const ask = !!lock && !!marketData && !known && misses < MAX_ASKS;

  // What is on screen is remembered, so that an answer running out later is asked for again behind it.
  const remember = !!lock && !!offer && (!mine || !sameOffer(mine.offer, offer) || (!!known && (!mine.whole || mine.misses > 0)));
  useEffect(() => {
    if (lock && offer && remember) setShown({ lock, key, offer, whole: !!known, misses: known ? 0 : misses });
  });

  useEffect(() => {
    if (!lock || !marketData || !ask || !visible) return;
    let current = true;
    const settle = (answer: LockOffer) => {
      if (!current) return;
      // Whole when every check behind the answer was kept; cut short, it counts against this wall's asks.
      const whole = knownLockOffer(lock, argument) !== null;
      setShown((was) => {
        const before = was && was.lock === lock && was.key === key ? was : null;
        if (whole) return { lock, key, offer: answer, whole: true, misses: 0 };
        return { lock, key, offer: before?.whole ? before.offer : answer, whole: before?.whole ?? false, misses: (before?.misses ?? 0) + 1 };
      });
    };
    lockOffer(lock, argument, {
      marketData,
      apiClient,
      signal: NEVER,
      // The pane's listing: the venue its key names, else the one saved with its ticker.
      resolveInstrument: async (typed) => {
        const parsed = parsePublicTickerKey(typed);
        return { symbol: parsed.symbol, exchange: parsed.exchange ?? (exchange || undefined) };
      },
    }).then(settle, (error: unknown) => {
      logFailure("shared.lock-wall", "Decide what a wall offers failed")(error);
      settle(NOTHING);
    });
    return () => { current = false; };
  }, [lock, marketData, ask, misses, visible, argument, key, exchange]);

  if (!offer) return { pending: true };
  return { pending: false, ...(lock ? lockWallCopy(lock, offer, argument ? displayTickerKey(argument) : null, gate) : {}) };
}
