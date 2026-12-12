import { useEffect, useState } from "react";

const MS_PER_MINUTE = 60_000;

/** The market's local minute, so its countdown and state turn over on the minute. */
export function useMinuteClock(active: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      const at = Date.now();
      // Back from hidden, the clock catches up; within the same minute nothing renders.
      setNow((previous) => Math.floor(previous / MS_PER_MINUTE) === Math.floor(at / MS_PER_MINUTE) ? previous : at);
      timer = setTimeout(tick, MS_PER_MINUTE - (at % MS_PER_MINUTE) + 50);
    };
    tick();
    return () => { if (timer) clearTimeout(timer); };
  }, [active]);
  return now;
}
