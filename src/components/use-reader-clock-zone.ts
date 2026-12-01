import { useSyncExternalStore } from "react";
import { readerClockZone } from "../utils/datetime-format";
import { readerClockSetting, subscribeReaderClockZone } from "../utils/utc-time";

/**
 * The zone times are read on (`readerClockZone`: `config set timezone`, else
 * the host's), re-rendering when the setting changes, so a list's times and
 * the header naming their zone move together.
 */
export function useReaderClockZone(): string {
  useSyncExternalStore(subscribeReaderClockZone, readerClockSetting, readerClockSetting);
  return readerClockZone();
}
