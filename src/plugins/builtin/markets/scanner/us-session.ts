import { useState } from "react";
import { useAgeClock } from "../../../../react/auto-refresh";
import { zonedDateKey } from "../../../../utils/zoned-date-time";
import { usScannerSessionClosed } from "../../shared/scanner-capture";

export const US_SCANNER_TIME_ZONE = "America/New_York";

/** Calendar closed state and current New York trading date for US scanner feeds. */
export function usScannerSessionState(now: number): { closed: boolean; tradingDay: string } {
  return {
    closed: usScannerSessionClosed(now),
    tradingDay: zonedDateKey(now, US_SCANNER_TIME_ZONE),
  };
}

/** Whether the US market is shut by the calendar (`usScannerSessionClosed`) and the current New York date, read again every half minute while visible. */
export function useUsScannerSession(): { closed: boolean; tradingDay: string } {
  const [mountedAt] = useState(Date.now);
  return usScannerSessionState(useAgeClock(mountedAt));
}

/** Whether the US market is shut by the calendar (`usScannerSessionClosed`), read again every half minute while the pane can be seen. */
export function useUsScannerSessionClosed(): boolean {
  return useUsScannerSession().closed;
}
