import { useEffect, useState } from "react";
import { apiClient } from "../../../api-client";
import { usePaneVisible } from "../../../state/app/activity";
import { displayTickerKey, parsePublicTickerKey } from "../../../utils/exchanges";
import { logFailure } from "../../../utils/log-failure";
import { useAssetData } from "../../runtime";
import { knownLockOffer, lockOffer, lockWallCopy, type LockOffer, type LockWallCopy, type ProLock } from "./pro-lock-note";

/** A wall with nothing to add: it has no lock, or its routes could not be asked. */
const NOTHING: LockOffer = { free: null, uncovered: false };

/**
 * Never fires. A route's answer is kept for the next wall of the symbol, so
 * no wall closing stops its check; the check's own deadline does.
 */
const NEVER = new AbortController().signal;

export interface LockWall extends LockWallCopy {
  /**
   * The lock's routes are being asked. The wall waits for them, a few
   * seconds at most, so it never shows an ask it then takes back and its
   * buttons never move under the pointer.
   */
  pending: boolean;
}

/**
 * What a pane's wall says for its lock and the pane's ticker, decided as the
 * pane's `fn` note decides it (`lockOffer`): the free route to name, or that
 * no plan reads anything for the ticker. The routes are asked once the pane
 * is on screen, and an answer is kept a while, so a wall drawn again says the
 * same at once.
 */
export function useLockWall(lock: ProLock | undefined, symbol: string | null | undefined, exchange = ""): LockWall {
  const marketData = useAssetData();
  const visible = usePaneVisible();
  const argument = symbol?.trim() || null;
  const key = `${argument ?? ""}\n${exchange}`;
  const [asked, setAsked] = useState<{ lock: ProLock; key: string; offer: LockOffer } | null>(null);
  const offer = !lock || !marketData ? NOTHING
    : asked?.lock === lock && asked.key === key ? asked.offer
      : knownLockOffer(lock, argument);
  const pending = !offer;

  useEffect(() => {
    if (!lock || !marketData || !pending || !visible) return;
    let current = true;
    const settle = (answer: LockOffer) => {
      if (current) setAsked({ lock, key, offer: answer });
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
  }, [lock, marketData, pending, visible, argument, key, exchange]);

  if (!offer) return { pending: true };
  return { pending: false, ...(lock ? lockWallCopy(lock, offer, argument ? displayTickerKey(argument) : null) : {}) };
}
