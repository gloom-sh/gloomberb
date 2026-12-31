import type { QuoteDataSource } from "../../../../types/financials";
import type { QuoteChangeBasis } from "../../../../market-data/market/change-basis";
import type { ExtendedSession } from "../../../../market-data/market/status";

export type AlertCondition = "above" | "below" | "crosses";
type AlertStatus = "active" | "triggered" | "expired";

export interface AlertRule {
  id: string;
  symbol: string;
  exchange?: string;
  /** Quote unit verified when setting the level, independent of the mutable last reading. */
  listingCurrency?: string;
  condition: AlertCondition;
  targetPrice: number;
  regularHoursOnly?: true;
  metric?: import("./metric-model").AlertMetric;
  /**
   * A move from the previous close rather than a price level: `targetPrice` is the move in percent,
   * `above` a rise, `below` a fall and `crosses` either.
   */
  move?: boolean;
  /** The session a move rule last went off in (the close it was measured from); it arms again in the next one. */
  moveSession?: string;
  /** Trading day of this device's last fire, independent of a later synced moveDay. */
  lastMoveFireDay?: string | null;
  /** The latest session a move rule went off in on a device, as its quote dates the move (changeSessionDate). */
  moveDay?: string;
  /** Written on every synced move rule by an app that syncs `moveDay`. */
  syncsMoveDay?: true;
  /** What the last move read was measured from, as its quote's change line names it. */
  lastMoveBasis?: QuoteChangeBasis;
  lastDailyClose?: string;
  lastCheckedTarget?: number;
  lastRatioInputs?: { numerator: number; numeratorAt: number; denominator: number; denominatorAt: number };
  createdAt: number;
  /** When an edit or re-arm last armed the rule; createdAt until then. Gloom Cloud emails a trigger once per arming. */
  armedAt?: number;
  status: AlertStatus;
  triggeredAt?: number;
  lastCheckedPrice?: number;
  /** Display-only price from a verified completed regular close when the live quote did not match the alert's session filter; never a trigger baseline. */
  lastDisplayPrice?: number;
  lastCheckedAt?: number;
  lastCheckError?: string;
  /** Observation time of the price read, independent of when the rule was checked. */
  lastQuoteUpdatedAt?: number;
  lastQuoteSource?: QuoteDataSource;
  lastQuoteProviderId?: string;
  /** The currency of the quote the alert was last checked on (USD): its listing's, which lists show beside it. */
  lastQuoteCurrency?: string;
  /** The venue that quote was from (ARCA), which names the listing of a rule set by symbol alone. */
  lastQuoteExchange?: string;
  /** That quote was of a London line in pence (117.35p), whose levels are written in pence. */
  lastQuotePence?: boolean;
  /** The pre-market, after-hours or overnight session the last reading's price is a print of, which lists say beside it. */
  lastQuoteSession?: ExtendedSession;
  lastQuoteClosed?: true;
  message?: string;
}
